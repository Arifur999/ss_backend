import status from "http-status";
import { env } from "../../config/env.js";
import { PRODUCT_NAME } from "../config/brand.js";
import AppError from "../errorHelpers/AppError.js";
import { prisma } from "../lib/prisma.js";
import { type CodeChannel } from "../shared/loginFlow.js";
import { maskEmail, maskPhone } from "../shared/loginIdentifier.js";
import { OTP_RESEND_COOLDOWN_SECONDS, OTP_SMS_TTL_MINUTES, otpSmsText, smsSendVerdict } from "../shared/otpSms.js";
import { sendOtpEmail } from "./email.js";
import { normalizeNumber, sendSms } from "./mram.js";
import { createOtp, discardOtp, secondsSinceLastOtp, setOtpChannel } from "./otp.js";

// ---------------------------------------------------------------------------
// Getting a one-time code to somebody.
//
// By SMS first, on the platform's own MRAM balance - never a shop's wallet -
// and by email when SMS cannot carry it: the gateway is down, the balance has
// run out, or the day's cap has been reached. A sign-up that cannot receive
// its code is a customer lost on their first screen, so "the text did not go"
// must never be the end of the road when there is an inbox to fall back on.
//
// Which channels an account may use at all is not decided here - the caller
// passes that in from shared/loginFlow.ts. This file only tries them in order
// and reports which one carried the code.
// ---------------------------------------------------------------------------

export type CodeRecipient = {
    id: string;
    email: string;
    full_name: string;
};

export type SentCode = {
    channel: CodeChannel;
    /** Where it went, masked: 017*****678 or ka***@gmail.com. */
    target: string;
};

const HOUR = 60 * 60 * 1000;

/**
 * Asked for again inside the cooldown.
 *
 * Its own class because it is not always a failure. Pressing "continue" twice
 * should land on the code screen, not on an error - a code is already on its
 * way - so the sign-in routes catch this one and say that instead.
 */
export class CodeCooldownError extends AppError {
    waitSeconds: number;
    constructor(waitSeconds: number) {
        super(status.TOO_MANY_REQUESTS, `Please wait ${waitSeconds} seconds before requesting a new code`);
        this.waitSeconds = waitSeconds;
    }
}

const tooSoon = (waitSeconds: number) => new CodeCooldownError(waitSeconds);

const tooMany = () =>
    new AppError(status.TOO_MANY_REQUESTS, "Too many codes were requested for this number. Please try again later, or sign in with your password.");

const cannotSend = () =>
    new AppError(status.SERVICE_UNAVAILABLE, "We could not send the code right now. Please try again in a moment, or sign in with your password.");

/**
 * Send a code for `purpose` to this account.
 *
 * `phone` is the number an SMS would go to - normally the account's sign-in
 * number, but a NEW number when one is being changed - or null when SMS is not
 * an option. `allowEmail` says whether the account's inbox may be used.
 *
 * Throws 429 inside the cooldown or when the number has been sent too many
 * codes, and 503 when nothing could carry it.
 */
export const sendLoginCode = async (input: {
    user: CodeRecipient;
    purpose: string;
    phone: string | null;
    allowEmail: boolean;
    /** Try email first even though SMS is available - the user asked for it. */
    preferEmail?: boolean;
    ip?: string;
}): Promise<SentCode> => {
    const { user, purpose } = input;

    // One wait for the account whichever way the code travels, so switching
    // channel is not a way round it.
    const sinceLast = await secondsSinceLastOtp(user.email, purpose);

    const wantSms = Boolean(input.phone) && !(input.preferEmail && input.allowEmail);

    if (wantSms && input.phone) {
        const now = Date.now();
        const startOfDay = new Date(now);
        startOfDay.setHours(0, 0, 0, 0);

        const [lastHour, lastDay, platformToday] = await Promise.all([
            prisma.otpSmsLog.count({ where: { phone: input.phone, created_at: { gte: new Date(now - HOUR) } } }),
            prisma.otpSmsLog.count({ where: { phone: input.phone, created_at: { gte: new Date(now - 24 * HOUR) } } }),
            prisma.otpSmsLog.count({ where: { success: true, created_at: { gte: startOfDay } } }),
        ]);

        const verdict = smsSendVerdict({
            secondsSinceLastCode: sinceLast,
            sentToPhoneLastHour: lastHour,
            sentToPhoneLastDay: lastDay,
            sentByPlatformToday: platformToday,
            platformDailyCap: env.OTP_SMS_DAILY_CAP,
        });

        if (!verdict.allowed && verdict.reason === "cooldown") throw tooSoon(verdict.waitSeconds);
        // The caller's own doing, so no quiet switch to email: that would turn
        // a limit on texts into a way to flood somebody's inbox instead.
        if (!verdict.allowed && verdict.reason !== "platform_daily") throw tooMany();

        const code = await createOtp(user.email, purpose, { ttlMinutes: OTP_SMS_TTL_MINUTES, channel: "sms" });

        if (verdict.allowed) {
            // The wording is the super admin's to set - see otp_sms_template.
            const settings = await prisma.platformSetting.findFirst({ select: { otp_sms_template: true } }).catch(() => null);
            const message = otpSmsText(PRODUCT_NAME, code, OTP_SMS_TTL_MINUTES, settings?.otp_sms_template);
            const result = await sendSms(normalizeNumber(input.phone), message, "transactional");

            // Logged whether or not it went: the request was made, and the
            // limits above are counted from these rows.
            await prisma.otpSmsLog.create({
                data: {
                    phone: input.phone,
                    purpose: purpose.split(":")[0] ?? purpose,
                    user_id: user.id,
                    ip: input.ip ?? "",
                    success: result.success,
                    error: result.success ? "" : result.error.slice(0, 300),
                },
            });

            if (result.success) return { channel: "sms", target: maskPhone(input.phone) };

            console.error(`[otp] SMS code could not be sent (${result.error}) - ${input.allowEmail ? "falling back to email" : "no fallback available"}`);
        } else {
            console.error("[otp] Daily SMS cap reached - codes are going by email for the rest of the day");
        }

        // The text did not go. The same code goes by email if this account may
        // be emailed one; otherwise it is thrown away so it cannot be guessed
        // at by somebody who knows a code is outstanding.
        if (input.allowEmail) {
            await setOtpChannel(user.email, purpose, "email");
            void sendOtpEmail(user.email, user.full_name, code);
            return { channel: "email", target: maskEmail(user.email) };
        }

        await discardOtp(user.email, purpose);
        throw cannotSend();
    }

    if (!input.allowEmail) throw cannotSend();

    if (sinceLast !== null && sinceLast < OTP_RESEND_COOLDOWN_SECONDS) {
        throw tooSoon(Math.max(1, Math.ceil(OTP_RESEND_COOLDOWN_SECONDS - sinceLast)));
    }

    const code = await createOtp(user.email, purpose, { channel: "email" });
    // Fire-and-forget, as issueOtp does: a slow mail provider must not hang
    // the request. sendOtpEmail never rejects.
    void sendOtpEmail(user.email, user.full_name, code);
    return { channel: "email", target: maskEmail(user.email) };
};

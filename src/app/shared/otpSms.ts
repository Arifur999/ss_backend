// ---------------------------------------------------------------------------
// One-time codes by SMS: what the message says, and when one may be sent.
//
// These messages are paid for by the platform, not by a shop's SMS wallet, and
// the routes that send them are open to anyone who has not signed in. That is
// the shape of a well-known fraud: a script asks for codes to thousands of
// numbers and somebody else's balance pays for every one. So the brake matters
// as much as the message, and both live here where they can be tested.
//
// Nothing in this file reaches the database or the gateway - the caller counts
// what has been sent and asks this file what that means.
// ---------------------------------------------------------------------------

/** How long a code sent by SMS stays valid. Longer than email's two minutes: a text can take a while to arrive. */
export const OTP_SMS_TTL_MINUTES = 5;

/** The wait between two codes for the same account, whichever way they travel. */
export const OTP_RESEND_COOLDOWN_SECONDS = 60;

/** Codes one number may be sent in an hour, and in a day. A person signing in needs one or two. */
export const OTP_SMS_PER_PHONE_HOUR = 5;
export const OTP_SMS_PER_PHONE_DAY = 10;

/**
 * Codes the whole platform sends by SMS in a day, unless OTP_SMS_DAILY_CAP
 * says otherwise. It bounds the worst case: whatever a script manages to do,
 * the bill for one day stops here, and codes go by email for the rest of it.
 */
export const OTP_SMS_DEFAULT_DAILY_CAP = 1000;

/**
 * The text message.
 *
 * Plain ASCII on purpose. A single Bangla character turns the whole message
 * into a "unicode" SMS, which fits 70 characters to a part instead of 160 and
 * is billed per part - this one stays a single part.
 *
 * The code comes early so it shows in the notification preview, and the word
 * "code" sits beside it because that is what phones look for when they offer
 * to fill it in.
 */
export function otpSmsText(productName: string, code: string, minutes: number = OTP_SMS_TTL_MINUTES): string {
    return `${productName} code: ${code}. Valid for ${minutes} minutes. Never share this code with anyone.`;
}

export type SmsSendCounts = {
    /** Seconds since the last code for this account, or null if there has been none. */
    secondsSinceLastCode: number | null;
    sentToPhoneLastHour: number;
    sentToPhoneLastDay: number;
    sentByPlatformToday: number;
    platformDailyCap: number;
};

export type SmsSendVerdict =
    | { allowed: true }
    | {
        allowed: false;
        /**
         * cooldown / phone_hourly / phone_daily are the caller's to wait out,
         * and are refused outright. platform_daily is nobody's fault: the
         * caller may still be sent the code another way.
         */
        reason: "cooldown" | "phone_hourly" | "phone_daily" | "platform_daily";
        waitSeconds: number;
    };

export function smsSendVerdict(counts: SmsSendCounts): SmsSendVerdict {
    if (counts.secondsSinceLastCode !== null && counts.secondsSinceLastCode < OTP_RESEND_COOLDOWN_SECONDS) {
        return {
            allowed: false,
            reason: "cooldown",
            waitSeconds: Math.max(1, Math.ceil(OTP_RESEND_COOLDOWN_SECONDS - counts.secondsSinceLastCode)),
        };
    }
    if (counts.sentToPhoneLastHour >= OTP_SMS_PER_PHONE_HOUR) {
        return { allowed: false, reason: "phone_hourly", waitSeconds: 60 * 60 };
    }
    if (counts.sentToPhoneLastDay >= OTP_SMS_PER_PHONE_DAY) {
        return { allowed: false, reason: "phone_daily", waitSeconds: 24 * 60 * 60 };
    }
    if (counts.platformDailyCap >= 0 && counts.sentByPlatformToday >= counts.platformDailyCap) {
        return { allowed: false, reason: "platform_daily", waitSeconds: 0 };
    }
    return { allowed: true };
}

/** OTP_SMS_DAILY_CAP from the environment: a whole number of zero or more, else the default. */
export function parseDailyCap(raw: string | undefined): number {
    const value = Number(String(raw ?? "").trim());
    if (String(raw ?? "").trim() === "" || !Number.isInteger(value) || value < 0) return OTP_SMS_DEFAULT_DAILY_CAP;
    return value;
}

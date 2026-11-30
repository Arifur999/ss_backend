import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    OTP_RESEND_COOLDOWN_SECONDS,
    OTP_SMS_DEFAULT_DAILY_CAP,
    OTP_SMS_PER_PHONE_DAY,
    OTP_SMS_PER_PHONE_HOUR,
    otpSmsText,
    parseDailyCap,
    smsSendVerdict,
    type SmsSendCounts,
} from "./otpSms.js";

const quiet: SmsSendCounts = {
    secondsSinceLastCode: null,
    sentToPhoneLastHour: 0,
    sentToPhoneLastDay: 0,
    sentByPlatformToday: 0,
    platformDailyCap: 1000,
};

describe("otpSmsText", () => {
    const text = otpSmsText("Furnify", "482913");

    it("carries the code and how long it lasts", () => {
        assert.ok(text.includes("482913"));
        assert.ok(text.includes("5 minutes"));
    });

    /**
     * One non-ASCII character makes the gateway send it as unicode: 70
     * characters to a part instead of 160, billed per part.
     */
    it("is plain ASCII and fits one SMS part", () => {
        assert.ok(/^[\x20-\x7E]+$/.test(text), "non-ASCII character in the OTP text");
        assert.ok(text.length <= 160, `${text.length} characters`);
    });

    it("tells the owner not to pass it on", () => {
        assert.ok(/never share/i.test(text));
    });
});

describe("smsSendVerdict", () => {
    it("lets the first code through", () => {
        assert.deepEqual(smsSendVerdict(quiet), { allowed: true });
    });

    it("makes a second request wait out the cooldown, and says how long", () => {
        const verdict = smsSendVerdict({ ...quiet, secondsSinceLastCode: 20 });
        assert.deepEqual(verdict, { allowed: false, reason: "cooldown", waitSeconds: OTP_RESEND_COOLDOWN_SECONDS - 20 });
    });

    it("lets a request through once the cooldown has passed", () => {
        assert.deepEqual(smsSendVerdict({ ...quiet, secondsSinceLastCode: OTP_RESEND_COOLDOWN_SECONDS }), { allowed: true });
    });

    it("stops one number being sent code after code", () => {
        const hourly = smsSendVerdict({ ...quiet, sentToPhoneLastHour: OTP_SMS_PER_PHONE_HOUR });
        assert.equal(hourly.allowed, false);
        assert.equal(!hourly.allowed && hourly.reason, "phone_hourly");

        const daily = smsSendVerdict({ ...quiet, sentToPhoneLastHour: 1, sentToPhoneLastDay: OTP_SMS_PER_PHONE_DAY });
        assert.equal(!daily.allowed && daily.reason, "phone_daily");
    });

    /**
     * The bound on the bill. Whatever a script does across however many
     * numbers and addresses, the platform sends this many texts in a day.
     */
    it("stops sending for the day once the platform's cap is reached", () => {
        const verdict = smsSendVerdict({ ...quiet, sentByPlatformToday: 1000 });
        assert.equal(!verdict.allowed && verdict.reason, "platform_daily");
    });

    it("sends nothing at all when the cap is zero", () => {
        const verdict = smsSendVerdict({ ...quiet, platformDailyCap: 0 });
        assert.equal(!verdict.allowed && verdict.reason, "platform_daily");
    });

    it("answers with the caller's own wait before the platform's", () => {
        const verdict = smsSendVerdict({ ...quiet, secondsSinceLastCode: 5, sentByPlatformToday: 5000 });
        assert.equal(!verdict.allowed && verdict.reason, "cooldown");
    });
});

describe("parseDailyCap", () => {
    it("reads a whole number", () => {
        assert.equal(parseDailyCap("250"), 250);
        assert.equal(parseDailyCap("0"), 0);
    });

    it("falls back to the default for anything else", () => {
        for (const raw of [undefined, "", "  ", "abc", "-5", "12.5"]) {
            assert.equal(parseDailyCap(raw), OTP_SMS_DEFAULT_DAILY_CAP, String(raw));
        }
    });
});

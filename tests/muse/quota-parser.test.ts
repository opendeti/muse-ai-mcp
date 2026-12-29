import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { classifyMuseFailure } from "../../src/domain/errors.js";
import { MuseStore } from "../../src/infra/store.js";
import { classifyPendingClipReply } from "../../src/muse/video-card.js";
import {
  buildRuntimeMuseQuotaLimit,
  extractInviteFromPayload,
  extractQuotaFromMuseRsc,
  extractQuotaFromPayload,
  isMuseAccountLimitedForKind,
  mergeMuseQuota,
  normalizeResetAtIso,
  parseQuotaFromText,
  parseResetAtToMs,
  reactivateExpiredMuseQuota,
} from "../../src/muse/quota-parser.js";

describe("Muse AI quota parser (total tokens, temporary limit, weekly limit)", () => {
  it("extracts weekly limit and 1B additional tokens from live Muse RSC subscription payload", () => {
    const rsc = [
      '0:{"a":"$@1","q":"","i":false}',
      '1:{"success":true,"subscription":{"subscriptionType":"FREE","tier":{"tierId":"hatch_free","name":"Muse Free","tierCode":"HATCH_FREE","isPaid":false,"rank":0},"usage":{"state":"METERED","percentUsed":63,"resetsAt":1798427379,"quotaStatus":"SUFFICIENT"},"statusSubtitle":"Weekly limit resets on Dec 28","usageRowLabel":"Free plan","usageRowValueLabel":"63% used","usageRowFooter":null,"billingSubtitle":null,"topupBalance":40000000,"topupTotal":40000000,"topupRowLabel":"Additional tokens","topupRowValueLabel":"0% used (1B tokens left)","topupEligible":true}}',
    ].join("\n");

    const q = extractQuotaFromMuseRsc(rsc, 1_700_000_000_000);
    assert.ok(q);
    assert.equal(q.status, "available");
    assert.equal(q.plan, "Muse Free");
    assert.equal(q.remaining, 1_000_000_000);
    assert.equal(q.total, 1_000_000_000);
    assert.equal(q.used, 0);
    assert.equal(q.unit, "tokens");
    assert.equal(q.weeklyLimit?.percentUsed, 63);
    assert.equal(q.weeklyLimit?.remaining, 37);
    assert.equal(q.weeklyLimit?.status, "available");
    assert.match(q.weeklyLimit?.resetAt ?? "", /^2026-12-28T/);
    assert.equal(q.totalTokens?.remaining, 1_000_000_000);
    assert.equal(q.totalTokens?.total, 1_000_000_000);
    assert.equal(q.totalTokens?.percentUsed, 0);
    assert.equal(q.temporaryLimit, null);
    assert.match(q.rawSummary ?? "", /Weekly: 63% used/);
    assert.match(q.rawSummary ?? "", /Tokens: 1B left/);
  });

  it("extracts temporary limit alongside weekly limit and total tokens from subscription payload", () => {
    const q = extractQuotaFromPayload(
      {
        subscription: {
          tier: { name: "Muse Free" },
          usage: { state: "METERED", percentUsed: 85, resetsAt: 1798427379, quotaStatus: "LOW" },
          statusSubtitle: "Weekly limit resets on Dec 28",
          usageRowLabel: "Free plan",
          usageRowValueLabel: "85% used",
          usageRowFooter: "Temporary limit reached. Resets in 2h 15m",
          topupBalance: 20_000_000,
          topupTotal: 40_000_000,
          topupRowLabel: "Additional tokens",
          topupRowValueLabel: "50% used (500M tokens left)",
        },
      },
      1_700_000_000_000,
    );

    assert.ok(q);
    assert.equal(q.status, "exhausted");
    assert.equal(q.weeklyLimit?.percentUsed, 85);
    assert.equal(q.weeklyLimit?.status, "low");
    assert.equal(q.temporaryLimit?.status, "exhausted");
    assert.equal(q.temporaryLimit?.resetAt, new Date(1_700_000_000_000 + (2 * 60 + 15) * 60_000).toISOString());
    assert.equal(q.totalTokens?.remaining, 500_000_000);
    assert.equal(q.totalTokens?.total, 1_000_000_000);
    assert.equal(q.totalTokens?.used, 500_000_000);
    assert.match(q.rawSummary ?? "", /Weekly: 85% used/);
    assert.match(q.rawSummary ?? "", /Temp: limited/);
    assert.match(q.rawSummary ?? "", /Tokens: 500M left/);
  });

  it("classifies weekly 100% used as low when additional tokens remain, and exhausted when 0 left", () => {
    const withTokens = extractQuotaFromPayload({
      subscription: {
        usage: { state: "METERED", percentUsed: 100, quotaStatus: "EXHAUSTED" },
        statusSubtitle: "Weekly limit resets on Dec 28",
        topupBalance: 40_000_000,
        topupTotal: 40_000_000,
        topupRowValueLabel: "0% used (1B tokens left)",
      },
    });
    assert.equal(withTokens?.status, "low");
    assert.equal(withTokens?.weeklyLimit?.status, "exhausted");
    assert.equal(withTokens?.totalTokens?.remaining, 1_000_000_000);

    const noTokens = extractQuotaFromPayload({
      subscription: {
        usage: { state: "METERED", percentUsed: 100, quotaStatus: "EXHAUSTED" },
        statusSubtitle: "Weekly limit resets on Dec 28",
        topupBalance: 0,
        topupTotal: 40_000_000,
        topupRowValueLabel: "100% used (0 tokens left)",
      },
    });
    assert.equal(noTokens?.status, "exhausted");
    assert.equal(noTokens?.totalTokens?.remaining, 0);
  });

  it("parses Settings General DOM text with weekly limit, temporary limit, and additional tokens", () => {
    const dom = `
      Usage
      Free plan
      Weekly limit resets on Dec 28
      67% used
      Temporary limit resets in 3h
      40% used
      Additional tokens
      Never expires
      0% used (1B tokens left)
    `;
    const q = parseQuotaFromText(dom, 1_700_000_000_000);
    assert.ok(q);
    assert.equal(q.source, "dom");
    assert.equal(q.status, "available");
    assert.equal(q.weeklyLimit?.percentUsed, 67);
    assert.equal(q.weeklyLimit?.resetAt, "2023-12-28T00:00:00.000Z");
    assert.equal(q.temporaryLimit?.percentUsed, 40);
    assert.equal(q.temporaryLimit?.resetAt, new Date(1_700_000_000_000 + 3 * 3_600_000).toISOString());
    assert.equal(q.totalTokens?.remaining, 1_000_000_000);
    assert.equal(q.totalTokens?.total, 1_000_000_000);
  });

  it("merges Settings RSC quota with an active temporary limit alert banner", () => {
    const rsc = extractQuotaFromPayload({
      subscription: {
        usage: { state: "METERED", percentUsed: 30, resetsAt: 1798427379, quotaStatus: "SUFFICIENT" },
        statusSubtitle: "Weekly limit resets on Dec 28",
        topupBalance: 40_000_000,
        topupTotal: 40_000_000,
        topupRowValueLabel: "0% used (1B tokens left)",
      },
    })!;
    const alert = parseQuotaFromText("You have hit a temporary limit. Resets in 45m.");
    const merged = mergeMuseQuota(rsc, alert);
    assert.equal(merged.status, "exhausted");
    assert.equal(merged.weeklyLimit?.percentUsed, 30);
    assert.equal(merged.temporaryLimit?.status, "exhausted");
    assert.equal(merged.totalTokens?.remaining, 1_000_000_000);
  });

  it("parses Vietnamese Muc su dung table (goi tuan, ngay dat lai, token bo sung) in both DOM and RSC", () => {
    const viDom = `
      Mức sử dụng
      Gói miễn phí
      Giới hạn hàng tuần đặt lại vào 28 thg 12
      Đã dùng 63%
      Token bổ sung
      Không bao giờ hết hạn
      Đã dùng 0% (còn 1 tỷ token)
    `;
    const fromDom = parseQuotaFromText(viDom, 1_700_000_000_000);
    assert.ok(fromDom);
    assert.equal(fromDom.status, "available");
    assert.equal(fromDom.plan, "Free plan");
    assert.equal(fromDom.weeklyLimit?.percentUsed, 63);
    assert.equal(fromDom.weeklyLimit?.resetAt, "2023-12-28T00:00:00.000Z");
    assert.equal(fromDom.totalTokens?.remaining, 1_000_000_000);
    assert.equal(fromDom.totalTokens?.total, 1_000_000_000);
    assert.equal(fromDom.totalTokens?.percentUsed, 0);

    const fromRsc = extractQuotaFromPayload({
      subscription: {
        tier: { name: "Muse Free" },
        usage: { state: "METERED", percentUsed: 42, resetsAt: 1798427379, quotaStatus: "SUFFICIENT" },
        statusSubtitle: "Giới hạn hàng tuần đặt lại vào 28 thg 12",
        usageRowLabel: "Gói miễn phí",
        usageRowValueLabel: "Đã dùng 42%",
        topupBalance: 20_000_000,
        topupTotal: 40_000_000,
        topupRowLabel: "Token bổ sung",
        topupRowValueLabel: "Đã dùng 50% (còn 500 triệu token)",
      },
    });
    assert.ok(fromRsc);
    assert.equal(fromRsc.status, "available");
    assert.equal(fromRsc.weeklyLimit?.percentUsed, 42);
    assert.equal(fromRsc.totalTokens?.remaining, 500_000_000);
    assert.equal(fromRsc.totalTokens?.total, 1_000_000_000);
    assert.equal(fromRsc.totalTokens?.used, 500_000_000);
  });

  it("separates weekly video generation limit (images still OK) from temporary limit and total token exhaustion", () => {
    const rsc = extractQuotaFromPayload({
      subscription: {
        usage: { state: "METERED", percentUsed: 63, resetsAt: 1798427379, quotaStatus: "SUFFICIENT" },
        statusSubtitle: "Weekly limit resets on Dec 28",
        topupBalance: 40_000_000,
        topupTotal: 40_000_000,
        topupRowValueLabel: "0% used (1B tokens left)",
      },
    })!;
    const videoBanner = parseQuotaFromText("You've reached your weekly video generation limit. Upgrade now to create more videos.");
    assert.ok(videoBanner);
    assert.equal(videoBanner.weeklyVideoLimit?.status, "exhausted");
    assert.equal(videoBanner.status, "available");

    const merged = mergeMuseQuota(rsc, videoBanner);
    assert.equal(merged.status, "available");
    assert.equal(merged.weeklyVideoLimit?.status, "exhausted");
    assert.equal(merged.temporaryLimit, null);
    assert.equal(merged.totalTokens?.remaining, 1_000_000_000);
    assert.match(merged.rawSummary ?? "", /Video weekly: limit reached \(images OK\)/);
  });

  it("extracts per-account invite code and remaining uses from /api/hatch/invite payload", () => {
    const inv = extractInviteFromPayload(
      {
        invite_state: "ELIGIBLE",
        has_redeemed_invite_code: true,
        code: "ABC123",
        invite_link: "https://muse.ai/join",
        max_uses: 3,
        use_count: 1,
      },
      1_700_000_000_000,
    );
    assert.ok(inv);
    assert.equal(inv.code, "ABC123");
    assert.equal(inv.state, "ELIGIBLE");
    assert.equal(inv.maxUses, 3);
    assert.equal(inv.useCount, 1);
    assert.equal(inv.usesLeft, 2);
    assert.equal(inv.hasRedeemedInviteCode, true);
    assert.equal(inv.inviteLink, "https://muse.ai/join");
    assert.equal(extractInviteFromPayload({ invite_state: "EXHAUSTED", code: "" }), null);
  });

  it("normalizes EN/VI relative durations, UTC clocks, and month-day dates into ISO timestamps and reactivates expired limits", () => {
    const ref = Date.parse("2026-12-24T10:00:00.000Z");
    assert.equal(normalizeResetAtIso("2h 15m", ref), "2026-12-24T12:15:00.000Z");
    assert.equal(normalizeResetAtIso("sau 45 phút", ref), "2026-12-24T10:45:00.000Z");
    assert.equal(normalizeResetAtIso("1 ngày 2 giờ", ref), "2026-12-25T12:00:00.000Z");
    assert.equal(normalizeResetAtIso("00:00 UTC", ref), "2026-12-25T00:00:00.000Z");
    assert.equal(normalizeResetAtIso("Dec 28", ref), "2026-12-28T00:00:00.000Z");
    assert.equal(normalizeResetAtIso("28 thg 12", ref), "2026-12-28T00:00:00.000Z");
    // Year rollover when checked in late December and reset is in January.
    assert.equal(normalizeResetAtIso("Jan 3", ref), "2027-01-03T00:00:00.000Z");
    assert.equal(parseResetAtToMs("28/12", ref), Date.parse("2026-12-28T00:00:00.000Z"));

    // Runtime temporary limit without explicit time receives a 30m default ISO reset and auto-reactivates after expiry.
    const runtimeTemp = buildRuntimeMuseQuotaLimit(null, "Temporary limit reached. Please try again later.", "image", ref);
    assert.equal(runtimeTemp.temporaryLimit?.status, "exhausted");
    assert.equal(runtimeTemp.temporaryLimit?.resetAt, new Date(ref + 30 * 60_000).toISOString());
    assert.equal(isMuseAccountLimitedForKind(runtimeTemp, "image", ref + 60_000), true);
    assert.equal(isMuseAccountLimitedForKind(runtimeTemp, "image", ref + 31 * 60_000), false);

    const reactivated = reactivateExpiredMuseQuota(runtimeTemp, ref + 31 * 60_000);
    assert.equal(reactivated.reactivated, true);
    assert.equal(reactivated.quota?.status, "available");
    assert.equal(reactivated.quota?.temporaryLimit, null);
  });

  it("strictly excludes limited accounts, auto-reactivates on expiry, and smoothly rotates healthy accounts in MuseStore", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "muse-rotate-"));
    try {
      const store = new MuseStore(dir);
      await store.initialize();
      await store.ensureAccount("acc-a", "Acc A");
      await store.ensureAccount("acc-b", "Acc B");
      await store.ensureAccount("acc-c", "Acc C");
      await store.markAccountStatus("acc-a", "connected", { makeDefault: true });
      await store.markAccountStatus("acc-b", "connected");
      await store.markAccountStatus("acc-c", "connected");

      const baseNow = Date.parse("2026-12-24T12:00:00.000Z");
      const futureShort = new Date(baseNow + 10 * 60_000).toISOString();
      const futureWeek = new Date(baseNow + 5 * 86_400_000).toISOString();

      // acc-a is default but has temporary limit; acc-b has 20% weekly; acc-c has 5% weekly + weekly video cap.
      await store.setAccountQuota("acc-a", {
        remaining: 1_000_000_000, total: 1_000_000_000, used: 0, unit: "tokens", checkedAt: baseNow,
        status: "exhausted", source: "runtime_limit", resetAt: futureShort,
        temporaryLimit: { label: "Temporary limit", percentUsed: 100, remaining: 0, total: 100, used: 100, unit: "%", resetAt: futureShort, status: "exhausted" },
      }, baseNow);
      await store.setAccountQuota("acc-b", {
        remaining: 1_000_000_000, total: 1_000_000_000, used: 0, unit: "tokens", checkedAt: baseNow,
        status: "available", source: "api",
        weeklyLimit: { label: "Weekly limit", percentUsed: 20, remaining: 80, total: 100, used: 20, unit: "%", resetAt: futureWeek, status: "available" },
      }, baseNow);
      await store.setAccountQuota("acc-c", {
        remaining: 1_000_000_000, total: 1_000_000_000, used: 0, unit: "tokens", checkedAt: baseNow,
        status: "available", source: "api",
        weeklyLimit: { label: "Weekly limit", percentUsed: 5, remaining: 95, total: 100, used: 5, unit: "%", resetAt: futureWeek, status: "available" },
        weeklyVideoLimit: { label: "Weekly video limit", percentUsed: 100, remaining: 0, total: 100, used: 100, unit: "%", resetAt: futureWeek, status: "exhausted" },
      }, baseNow);

      // Image auto-selection skips acc-a (temp limit), starts with lowest weekly usage (acc-c 5%), then smoothly rotates to acc-b (20%) and back to acc-c.
      const img1 = await store.selectConnectedAccount({ accountId: "auto", now: baseNow });
      const img2 = await store.selectConnectedAccount({ accountId: "auto", now: baseNow });
      const img3 = await store.selectConnectedAccount({ accountId: "auto", now: baseNow });
      assert.deepEqual([img1.id, img2.id, img3.id], ["acc-c", "acc-b", "acc-c"]);

      // Video auto-selection skips BOTH acc-a (temp limit) and acc-c (weekly video limit), picking only acc-b.
      const vid1 = await store.selectConnectedAccount({ accountId: "auto", forVideo: true, now: baseNow });
      assert.equal(vid1.id, "acc-b");

      // After acc-a's temporary limit expires, acc-a auto-reactivates and joins the rotation!
      const afterReset = baseNow + 11 * 60_000;
      const pickedAfterReset = await store.selectConnectedAccount({ accountId: "auto", now: afterReset });
      assert.equal(pickedAfterReset.id, "acc-a");
      const persistedA = (await store.listAccounts()).accounts.find((a) => a.id === "acc-a")!;
      assert.equal(persistedA.quota?.status, "available");
      assert.equal(persistedA.quota?.temporaryLimit, null);

      // When ALL accounts are limited for video, selectConnectedAccount throws quota_exceeded instead of picking a limited account.
      await store.recordRuntimeQuotaLimit("acc-a", "Weekly video generation limit reached", "video", afterReset);
      await store.recordRuntimeQuotaLimit("acc-b", "Weekly video generation limit reached", "video", afterReset);
      await assert.rejects(
        () => store.selectConnectedAccount({ accountId: "auto", forVideo: true, now: afterReset + 1_000 }),
        (err: unknown) => err instanceof Error && /reached their video limit/i.test(err.message),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves weekly video generation limit notices after long preambles across errors, video-card, quota-parser, and store", async () => {
    const longReply = [
      "Generating your 24-second 16:9 sequence — TD_LOC50 stone quern veranda, Huyen Nha in milk-cream top and cinnamon apron, locked-off tripod with 0ms cuts. Locked in: S01 bamboo cover lift, S02–S04 soaked beans checked and rinsed, S05 basin to the quern shelf, S06–S07 pitcher/scoop and catching basin set, S08 T-bar grip and first scoop. Audio is handwork and mountain ambience only.",
      "",
      "Muse:",
      "",
      "You’ve reached your weekly video generation limit. Upgrade now to create more videos.",
      "",
      "Upgrade",
      "",
      "I couldn't render this one — your weekly video generation limit has been reached, so all eight shots are missing.",
    ].join("\n");

    // 1) classifyMuseFailure & classifyPendingClipReply must fail fast and retain the weekly video limit phrase.
    const err = classifyMuseFailure(longReply);
    assert.equal(err.code, "quota_exceeded");
    assert.match(err.message, /weekly video generation limit/i);

    const pending = classifyPendingClipReply(longReply, { hasVideoCard: false, elapsedMs: 5_000 });
    assert.equal(pending.terminalError?.code, "quota_exceeded");
    assert.match(pending.terminalError?.message ?? "", /weekly video generation limit/i);

    // 2) buildRuntimeMuseQuotaLimit must classify against the full message, preserving 2B tokens & image eligibility.
    const now = Date.parse("2026-12-29T03:00:00.000Z");
    const prevQuota = {
      remaining: 2_000_000_000,
      total: 2_000_000_000,
      used: 0,
      unit: "tokens",
      plan: "Muse Free",
      resetAt: "2027-01-03T00:00:00.000Z",
      checkedAt: now - 60_000,
      status: "available" as const,
      source: "api" as const,
      weeklyLimit: {
        label: "Weekly limit",
        percentUsed: 0,
        remaining: 100,
        total: 100,
        used: 0,
        unit: "%",
        resetAt: "2027-01-03T00:00:00.000Z",
        status: "available" as const,
      },
      totalTokens: {
        label: "Additional tokens",
        percentUsed: 0,
        remaining: 2_000_000_000,
        total: 2_000_000_000,
        used: 0,
        unit: "tokens",
        resetAt: null,
        status: "available" as const,
      },
    };
    const updated = buildRuntimeMuseQuotaLimit(prevQuota, longReply, "video", now);
    assert.equal(updated.status, "available");
    assert.equal(updated.totalTokens?.remaining, 2_000_000_000);
    assert.equal(updated.weeklyVideoLimit?.status, "exhausted");
    assert.equal(updated.weeklyVideoLimit?.resetAt, "2027-01-03T00:00:00.000Z");
    assert.match(updated.error ?? "", /weekly video generation limit/i);
    assert.equal(isMuseAccountLimitedForKind(updated, "video", now + 1_000), true);
    assert.equal(isMuseAccountLimitedForKind(updated, "image", now + 1_000), false);

    // 3) MuseStore.saveJob (noteQuotaOutcome) must pass full job.reply so timeout+reply records weeklyVideoLimit, not total exhaustion,
    //    and must NOT misclassify benign words like "temporary" in a normal timeout reply as a quota limit.
    const dir = mkdtempSync(path.join(os.tmpdir(), "muse-note-quota-"));
    try {
      const store = new MuseStore(dir);
      await store.initialize();
      await store.ensureAccount("acc-video-cap", "Video Cap");
      await store.ensureAccount("acc-benign-timeout", "Benign Timeout");
      await store.markAccountStatus("acc-video-cap", "connected");
      await store.markAccountStatus("acc-benign-timeout", "connected");
      await store.setAccountQuota("acc-video-cap", prevQuota, now);
      await store.setAccountQuota("acc-benign-timeout", prevQuota, now);

      await store.saveJob({
        id: "11111111-1111-4111-8111-111111111111",
        accountId: "acc-video-cap",
        kind: "video",
        status: "failed",
        progress: 0,
        prompt: "Test prompt",
        newThread: true,
        referenceFiles: [],
        outputDirectory: dir,
        download: true,
        mediaUrls: [],
        downloadedFiles: [],
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        errorCode: "timeout",
        error: "Muse AI did not produce a finished video within the polling window.",
        reply: longReply,
      });

      await store.saveJob({
        id: "22222222-2222-4222-8222-222222222222",
        accountId: "acc-benign-timeout",
        kind: "video",
        status: "failed",
        progress: 0,
        prompt: "Test prompt",
        newThread: true,
        referenceFiles: [],
        outputDirectory: dir,
        download: true,
        mediaUrls: [],
        downloadedFiles: [],
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        errorCode: "timeout",
        error: "Muse AI did not produce a finished video within the polling window.",
        reply: "Generating your video of a temporary wooden shelter in the bamboo forest.",
      });

      const list = (await store.listAccounts()).accounts;
      const capAcc = list.find((a) => a.id === "acc-video-cap")!;
      assert.equal(capAcc.quota?.status, "available");
      assert.equal(capAcc.quota?.totalTokens?.remaining, 2_000_000_000);
      assert.equal(capAcc.quota?.weeklyVideoLimit?.status, "exhausted");
      assert.ok(capAcc.quota?.weeklyVideoLimit?.resetAt);

      const benignAcc = list.find((a) => a.id === "acc-benign-timeout")!;
      assert.equal(benignAcc.quota?.status, "available");
      assert.equal(benignAcc.quota?.temporaryLimit ?? null, null);
      assert.equal(benignAcc.quota?.weeklyVideoLimit ?? null, null);
      assert.equal(benignAcc.quota?.totalTokens?.remaining, 2_000_000_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

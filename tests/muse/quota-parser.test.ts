import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractInviteFromPayload,
  extractQuotaFromMuseRsc,
  extractQuotaFromPayload,
  mergeMuseQuota,
  parseQuotaFromText,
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
    assert.equal(q.temporaryLimit?.resetAt, "2h 15m");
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
    assert.equal(q.weeklyLimit?.resetAt, "Dec 28");
    assert.equal(q.temporaryLimit?.percentUsed, 40);
    assert.equal(q.temporaryLimit?.resetAt, "3h");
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
    assert.equal(fromDom.weeklyLimit?.resetAt, "28 thg 12");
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
});

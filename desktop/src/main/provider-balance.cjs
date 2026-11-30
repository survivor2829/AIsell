// A supplier refusing work because our API account has no money or quota left
// (DeepSeek 402 "Insufficient Balance" 2026-11-16, 百炼 Arrearage, quota used up).
// Every feature shows it as "API余额不足". The customer's own 算力 running out is a
// different case: the company gateway answers 402 credit_exhausted for it.
"use strict";

const API_BALANCE_MESSAGE = "API余额不足，请联系客服处理后再试。";
const CREDIT_MESSAGE = "算力已用完，请联系客服充值后继续使用。";
// A sub-account past the cap its main account set (team accounts, 2026-11-30): the pool itself is fine.
const MEMBER_QUOTA_MESSAGE = "子账号的算力额度用完了，请联系主账号调整额度。";
const creditMessage = (body) => body?.reason === "member_quota" ? MEMBER_QUOTA_MESSAGE : CREDIT_MESSAGE;
const SUPPLIER_BALANCE = /insufficient[_\s-]*(?:account[_\s-]*)?(?:balance|quota|user[_\s-]*quota|funds|credit)|arrearage|account[_\s-]*overdue|overdue[_\s-]*payment|quota[_\s-]*exhausted|余额不足|欠费|额度不足|额度已用完/iu;

function bodyText(body) {
  if (typeof body === "string") return body.slice(0, 65536);
  try { return JSON.stringify(body ?? "").slice(0, 65536); } catch { return ""; }
}

// True when a rejection body says the supplier account is out of balance/quota.
function supplierBalanceRefused(body) {
  if (body && typeof body === "object" && body.error === "credit_exhausted") return false;
  return SUPPLIER_BALANCE.test(bodyText(body));
}

module.exports = { API_BALANCE_MESSAGE, CREDIT_MESSAGE, MEMBER_QUOTA_MESSAGE, creditMessage, supplierBalanceRefused };

#!/usr/bin/env node
// ============================================
// 管理端配置生成工具
// 用法：node admin-tool.js <管理口令> <入口密钥>
// 输出：可直接写入 admin.local.js 的两行摘要、管理地址，以及改口令时同步数据库的 SQL
// ============================================
const crypto = require("crypto");

function sha256(text) {
    return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

const password = process.argv[2];
const entryKey = process.argv[3];

if (!password || !entryKey) {
    console.log("用法：node admin-tool.js <管理口令> <入口密钥>");
    process.exit(1);
}

// 以下三个盐值与 script.js 中保持一致
const pwdHash = sha256("hutb-foodmap:pwd:" + password);
const entryHash = sha256("hutb-foodmap:entry:" + entryKey);
const token = sha256("hutb-foodmap:token:" + password);

console.log("// ===== ① 把下面两行写入 admin.local.js =====");
console.log('window.ADMIN_PASSWORD_SHA256 = "' + pwdHash + '";');
console.log('window.ADMIN_ENTRY_SHA256 = "' + entryHash + '";');
console.log("");
console.log("// ===== ② 管理地址（<域名> 换成站点地址，如 food-map-48504.app.workbuddy.host）=====");
console.log("https://<域名>/?sharecode=GNNT3EVLDU&mgr=" + encodeURIComponent(entryKey));
console.log("");
console.log("// ===== ③ 改了口令时，还需在云数据库执行这条 SQL 同步管理令牌 =====");
console.log("update public.admin_secrets set token = '" + token + "', updated_at = now() where id = 1;");

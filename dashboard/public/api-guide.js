export function populateGuide(guide, { copyField, node, t }) {
  const base = location.origin + "/api/v1/ext";
  guide.append(copyField(base, t("复制 API 地址", "Copy API base URL")),
    node("p", null, t("远程调用请用 HTTPS，本机可用回环地址。令牌仅放在请求头中，勿写入网址、脚本或日志。",
      "Use HTTPS remotely or loopback on this host. Keep the token in the request header, out of URLs, scripts and logs.")),
    node("code", "api-example", "Authorization: Bearer <token>"),
    node("p", "muted", t("下列示例仅展示部分 JSON 返回字段。", "Examples show selected JSON response fields.")));
  const endpoints = node("div", "api-endpoints");
  for (const [name, query, description, example] of [
    ["usage", "?preset=7d",
      t("默认查询看板当地今天。可选 date=YYYY-MM-DD、preset（today、yesterday、7d、30d、90d）或 from 和 to。日期区间含首尾，最长 90 天，截止日期不晚于今天。",
        "Defaults to today on the dashboard. Use date=YYYY-MM-DD, preset (today, yesterday, 7d, 30d, 90d), or from and to. Ranges include both dates, up to 90 days ending by today."),
      { sources: [{ id: "local", totalTokens: 1200, costUSD: 0.03, costPartial: false }] }],
    ["prices", "?q=example&limit=1&offset=0",
      t("q 搜索模型或提供商，limit 默认 50、上限 200，offset 从 0 起。费率单位为美元／百万 Token。",
        "Search models or providers with q. The default limit is 50, capped at 200. Offset starts at 0. Rates are USD per million tokens."),
      { total: 1, items: [{ model: "example", rates: { input: 1, output: 2 } }] }],
    ["sources", "",
      t("无需参数。返回采集器及设备的采集状态。", "No parameters. Returns collection status by provider and device."),
      { sources: [{ id: "codex", status: "ready" }] }],
  ]) {
    const section = node("section");
    const heading = node("h3");
    heading.append(node("code", null, "GET /api/v1/ext/" + name), node("code", "muted", name + ":read"));
    section.append(heading, node("p", null, description),
      copyField(base + "/" + name + query, t("复制请求网址", "Copy request URL")),
      node("code", "api-example", JSON.stringify(example)));
    endpoints.append(section);
  }
  guide.append(endpoints, node("h3", null, t("状态码", "Status codes")),
    node("p", null, t("200 成功 · 400 参数错误 · 401 令牌缺失或失效 · 403 来源或权限不符 · 404 接口已关闭或路径错误 · 503 数据暂不可用",
      "200 OK · 400 Invalid parameters · 401 Missing or invalid token · 403 Origin or scope denied · 404 API off or path unknown · 503 Data unavailable")),
    node("p", null, t("每枚令牌每分钟限 60 次请求。收到 429 时，按 Retry-After 指定的秒数等待。",
      "Each token allows 60 requests per minute. For 429, wait the number of seconds in Retry-After.")));
}

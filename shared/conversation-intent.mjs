export function ruleReferences(text) {
  return [...new Set(Array.from(text.matchAll(/(?<![a-z0-9])r\s*([1-9]\d{0,8})(?![a-z0-9])/gi), m => 'R' + m[1]))];
}

// The client and server agree on hard read-only requests and explicit overrides.
// "auto" is unresolved: only the server can interpret it with the saved thread.
export function conversationIntent(content, mode = 'auto') {
  const text = content.trim().replace(/\s+/g, ' ');
  if (mode === 'chat' || /(?:不要|不用|别再?|无需|暂不|禁止|停止|先不|不必|不需要).{0,10}(?:测|执行|操作|打开|跑|验证|浏览器|访问)|仅对话|只(?:需|想)?(?:问|了解|解释|回答|分析|讨论|看报告)|\b(?:do not|don't|no need to) (?:run|test|retest|open)\b/i.test(text)) return 'chat';
  if (mode !== 'auto') return mode;
  if (/^R\s*[1-9]\d{0,8}(?:(?:[、，,\s]+|和|及)R\s*[1-9]\d{0,8})*[。？?]?$/i.test(text)
    || /^(?:追问|我想问|请教)|(?:测过|测了|检查过|复测过|探索过)(?:吗|没有|没)[？?。]?$/u.test(text)) return 'chat';
  if (/^(?:请)?(?:只|单独|仅)?(?:复测|重测|测)\s*R\s*\d+[。！!]?$/i.test(text)) return 'target';
  if (/^(?:请)?继续(?:补测|测试)(?:刚才没测完的地方)?(?:，跳过已经核对通过的项目)?[。！!]?$/u.test(text)) return 'resume';
  if (/^(?:请|帮我)?(?:解释|解读|请问|问一下|总结|分析一下|说明一下)|^(?:why|how|what|explain|describe)\b|(?:测试|复测|补测|探索)(?:报告|记录|过程|结果|结论|证据|情况)[。？?]?$|(?:怎么|为什么|为何|如何|看不懂|什么意思|啥意思|有什么建议|什么原因|是什么)/i.test(text)) return 'chat';
  return 'auto';
}

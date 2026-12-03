const toolOnlyMessages = new Set([
  '本轮处理已结束，没有文本回复。',
  'This turn has ended with no text reply.',
  'Этот раунд завершён без текстового ответа.',
]);

// Matches the native Bots isNoReply response syntax.
const marker = /^[\s`*_"']*no[_ ]reply[\s`*_"'.!]*$/iu;
const unquotedMarkerLine = /^[\t *_]*no[_ ]reply[\t *_.!]*$/iu;

/** Interpret the reserved Bot control response only at the transport boundary. */
export function weixinAnswerText(answer) {
  if (typeof answer !== 'string') return '';
  let text = answer.trim();
  if (toolOnlyMessages.has(text) || marker.test(text) || /^```(?:text|plaintext)\s+no[_ ]reply\s*```$/iu.test(text)) return '';
  const lines = text.split('\n');
  if (lines.every(line => !line.trim() || marker.test(line))) return '';
  // A bare final control line is protocol. An example quoted in prose, inline
  // code or a fenced block remains part of the actual response.
  while (lines.length && (!lines.at(-1).trim() || unquotedMarkerLine.test(lines.at(-1)))) lines.pop();
  text = lines.join('\n').trimEnd();
  return toolOnlyMessages.has(text) || marker.test(text) ? '' : text;
}

// Recognize conventional handoff
// prose conservatively; a question, recommendation or other business content wins.
export function dispatchReceiptOnly(text, recipients) {
  if (/[?？:：「“]/u.test(text)) return false;
  const clauses = text.replace(/^(?:您好|你好|董事长)[，,、\s]*/u, '')
    .split(/[，,。；;！!\n]+/u).map(part => part.trim()).filter(Boolean);
  const [first, ...rest] = clauses;
  const handoff = first?.match(/^(?:我)?(?:刚刚|刚才|刚)?(?:已经|已)(?:交给|转交给?|转给|转派给?|派给|分派给?|安排|请|委托)了?\s*(.+)$/u);
  const role = handoff && recipients.flatMap(name => [name, name.replace(/^董事长办公室/u, '办公室')])
    .find(label => label && handoff[1].startsWith(label))
    || handoff?.[1].match(/^([\p{Script=Han}A-Za-z0-9· ]{0,28}?(?:主任|经理|负责人|组长|专员|工程师|助理))/u)?.[1];
  if (!role) return false;
  const work = handoff[1].slice(role.length).trim();
  // Limit this to the handoff itself, including the earlier contact-assistant
  // wording. A statement of findings appended to the same clause stays visible.
  if (!/^(?:(?:负责|跟进|接手|接单|处理)(?:了|此事|这件事|这项任务|这条请求)?|安排.{1,32}的专属助理查看最新对话)?$/u.test(work)) return false;
  const pending = /^(?:(?:如果|若)?(?:适合回(?:复)?(?:的话)?|不用(?:再)?回(?:复)?|不适合回(?:复)?)|助理会给[您你]一句(?:能|可以)直接用的回复|也会说明原因)$/u;
  const followUp = /^(?:(?:处理完|办好|完成|有结果|结果出来)后?)?(?:我|助理|主任|结果|后续)?(?:会|将|再|会再)(?:直接)?(?:回复到这条微信|回复[您你]|通过微信回复[您你]|在微信(?:里|上)?(?:告诉|回复)[您你]|把结果(?:发给|回复给)[您你]|同步(?:给[您你]|结果)|告诉[您你])$/u;
  return rest.every(part => pending.test(part) || followUp.test(part) || ['请稍等', '请稍候'].includes(part));
}

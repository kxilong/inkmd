// 规范化换行并去掉会在编辑器顶部显示成空段落的字符。
export function normalizeMd(text: string) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/^[\uFEFF\u200B-\u200D]+/, '')
    .replace(/^(?:[ \t\u00A0\u200B-\u200D\uFEFF]*(?:&nbsp;|<br\s*\/?>)?[ \t\u00A0\u200B-\u200D]*\n)+/i, '')
}

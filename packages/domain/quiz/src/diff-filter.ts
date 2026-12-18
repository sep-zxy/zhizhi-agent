export function normalizePlainTextForDiff(markdown: string): string {
  return markdown
    .normalize('NFKC')
    .replace(/^[ \t]*[\x60~]{3,}.*$/gm, '')
    .replace(/!?\[([^\]]*)\]\((?:\\.|[^()\n]|\([^)\n]*\))*\)/g, '$1')
    .replace(/^[ \t>]*(?:(?:[-+*]|\d+[.)])[ \t]+)+/gm, '')
    .replace(/[\s\p{P}*\x60~+<>=|]/gu, '')
}

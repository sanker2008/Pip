const labels = new Map([
  ['none', '关闭'], ['minimal', '最低'], ['low', '低'], ['medium', '中'],
  ['high', '高'], ['xhigh', '超高'], ['max', 'Max'], ['ultra', 'Ultra'],
]);

export function effortLabel(value) {
  return labels.get(value) ?? value;
}

// Some catalogs list variants in discovery order. Keep unrecognized provider values in their original order.
export function orderedEfforts(levels) {
  const supported = new Set(levels);
  return [...labels.keys()].filter(level => supported.has(level)).concat(levels.filter(level => !labels.has(level)));
}

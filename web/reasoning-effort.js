import { t } from './i18n.js';
const labels = new Map([
  ['none', t('关闭')], ['minimal', t('最低')], ['low', t('低')], ['medium', t('中')],
  ['high', t('高')], ['xhigh', t('超高')], ['max', 'Max'], ['ultra', 'Ultra'],
]);

export function effortLabel(value) {
  return labels.get(value) ?? value;
}

// Some catalogs list variants in discovery order. Keep unrecognized provider values in their original order.
export function orderedEfforts(levels) {
  const supported = new Set(levels);
  return [...labels.keys()].filter(level => supported.has(level)).concat(levels.filter(level => !labels.has(level)));
}

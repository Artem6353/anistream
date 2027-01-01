import { describe, expect, it } from 'vitest';
import { episodeName } from '@/lib/episode-name';

/* ТЗ 1.3: реальное название серии из источника, иначе русское «Серия N» — не «Episode N». */
describe('episodeName: подпись серии', () => {
  it('реальное название из таблицы episodes (с обрезкой пробелов)', () => {
    expect(episodeName({ '1': '  Романс на рассвете  ' }, 1)).toBe('Романс на рассвете');
  });

  it('номер как число и как строка ключа — один результат', () => {
    const names = { '1134': 'Король пиратов' };
    expect(episodeName(names, 1134)).toBe('Король пиратов');
  });

  it('нет названия для номера → «Серия N»', () => {
    expect(episodeName({ '1': 'Пилот' }, 2)).toBe('Серия 2');
    expect(episodeName({}, 7)).toBe('Серия 7');
    expect(episodeName(undefined, 12)).toBe('Серия 12');
  });

  it('пустое/пробельное название не считается названием → «Серия N»', () => {
    expect(episodeName({ '3': '' }, 3)).toBe('Серия 3');
    expect(episodeName({ '3': '   ' }, 3)).toBe('Серия 3');
  });

  it('fallback всегда по-русски, без англицизма «Episode N»', () => {
    const label = episodeName(undefined, 5);
    expect(label).toBe('Серия 5');
    expect(label).not.toMatch(/Episode/i);
  });
});

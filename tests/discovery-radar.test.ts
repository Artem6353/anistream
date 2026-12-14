import { describe, expect, it } from 'vitest';
import { buildSparqlQuery, mapWikidataKind, normalizeWikidataItem } from '../scripts/discovery-radar.mjs';

describe('AniNova metadata-only Radar', () => {
  it('maps only explicitly supported Wikidata root classes', () => {
    expect(mapWikidataKind('http://www.wikidata.org/entity/Q1107')).toBe('anime');
    expect(mapWikidataKind('http://www.wikidata.org/entity/Q8274')).toBe('manga');
    expect(mapWikidataKind('http://www.wikidata.org/entity/Q1004')).toBe('comic');
    expect(mapWikidataKind('http://www.wikidata.org/entity/Q8261')).toBe('novel');
    expect(mapWikidataKind('http://www.wikidata.org/entity/Q999999')).toBeNull();
  });

  it('normalizes Wikidata labels without asserting Russian availability or rights', () => {
    const item = normalizeWikidataItem({
      item: { value: 'http://www.wikidata.org/entity/Q123' },
      kind: { value: 'http://www.wikidata.org/entity/Q1107' },
      enLabel: { value: 'Example Anime' },
      ruLabel: { value: 'Пример аниме' },
      itemDescription: { value: 'An animated work' }
    });
    expect(item).toMatchObject({
      canonical_key: 'wikidata:Q123',
      media_type: 'anime',
      title_primary: 'Example Anime',
      title_ru: 'Пример аниме',
      metadata_status: 'needs_review',
      publication_review_status: 'pending_review',
      source_key: 'wikidata'
    });
    expect(item.metadata.language_availability_verified).toBe(false);
    expect(item.metadata.rights_verified).toBe(false);
  });

  it('rejects unknown classes and entities without labels', () => {
    expect(normalizeWikidataItem({
      item: { value: 'http://www.wikidata.org/entity/Q123' },
      kind: { value: 'http://www.wikidata.org/entity/Q777' },
      enLabel: { value: 'Unknown' }
    })).toBeNull();
    expect(normalizeWikidataItem({
      item: { value: 'http://www.wikidata.org/entity/Q123' },
      kind: { value: 'http://www.wikidata.org/entity/Q1107' }
    })).toBeNull();
  });

  it('bounds every page to 200–500 records and supports offsets', () => {
    expect(buildSparqlQuery(500, 500)).toContain('LIMIT 500');
    expect(buildSparqlQuery(500, 500)).toContain('OFFSET 500');
    expect(buildSparqlQuery(0, 1)).toContain('LIMIT 200');
    expect(buildSparqlQuery(0, 900)).toContain('LIMIT 500');
  });
});

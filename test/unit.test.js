const { generateCode } = require('../src/codegen');
const { validateUrl, validateAlias } = require('../src/validate');

describe('generateCode', () => {
  test('returns a 7 character alphanumeric code', () => {
    expect(generateCode()).toMatch(/^[A-Za-z0-9]{7}$/);
  });

  test('does not repeat across a large sample', () => {
    const codes = new Set(Array.from({ length: 5000 }, () => generateCode()));
    expect(codes.size).toBe(5000);
  });
});

describe('validateUrl', () => {
  test('accepts and normalises a normal https URL', () => {
    expect(validateUrl('https://example.com/a?b=1').url).toBe('https://example.com/a?b=1');
  });

  test.each([
    ['empty string', ''],
    ['not a URL', 'hello world'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['data scheme', 'data:text/html,hi'],
    ['ftp scheme', 'ftp://example.com/file'],
    ['embedded credentials', 'https://user:pass@example.com'],
    ['non-string', 42],
  ])('rejects %s', (_name, value) => {
    expect(validateUrl(value).error).toBeDefined();
  });

  test('rejects a URL that points at this service', () => {
    expect(validateUrl('http://short.test/abc', { selfHost: 'short.test' }).error).toBeDefined();
  });

  test('rejects URLs over 2048 characters', () => {
    expect(validateUrl('https://example.com/' + 'a'.repeat(2100)).error).toBeDefined();
  });
});

describe('validateAlias', () => {
  test('accepts letters, numbers, dash and underscore', () => {
    expect(validateAlias('my-link_1').alias).toBe('my-link_1');
  });

  test.each(['ab', 'has space', 'bad!chars', 'x'.repeat(33), 'api', 'HEALTH'])(
    'rejects %s',
    (value) => {
      expect(validateAlias(value).error).toBeDefined();
    }
  );
});

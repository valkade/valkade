import { describe, expect, it } from 'vitest';
import { isSignInRejectedUrl, systemBrowserUrl } from './sign-in-rejection';

describe('isSignInRejectedUrl', () => {
  it.each([
    'https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fmail.google.com%2F',
    'https://accounts.google.com/signin/rejected?rrk=46&hl=en',
    'https://accounts.google.com/signin/v2/rejected',
  ])('recognizes %s', (url) => {
    expect(isSignInRejectedUrl(url)).toBe(true);
  });

  it.each([
    'https://accounts.google.com/v3/signin/identifier',
    'http://accounts.google.com/signin/rejected',
    'https://accounts.google.com.evil.example/signin/rejected',
    'https://evil.example/signin/rejected',
    'not a url',
  ])('ignores %s', (url) => {
    expect(isSignInRejectedUrl(url)).toBe(false);
  });
});

describe('systemBrowserUrl', () => {
  it('continues the refused sign-in in the system browser', () => {
    const url = 'https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fmail.google.com%2Fmail%2F';
    expect(systemBrowserUrl(url)).toBe('https://mail.google.com/mail/');
  });

  it('falls back to Google sign-in when continue is missing, has credentials, or is not http(s)', () => {
    expect(systemBrowserUrl('https://accounts.google.com/signin/rejected')).toBe('https://accounts.google.com/');
    expect(systemBrowserUrl('https://accounts.google.com/signin/rejected?continue=javascript%3Aalert(1)')).toBe('https://accounts.google.com/');
    expect(systemBrowserUrl('https://accounts.google.com/signin/rejected?continue=https%3A%2F%2Fuser%3Apass%40evil.example%2F')).toBe('https://accounts.google.com/');
  });

  it('opens other web pages as they are and nothing else', () => {
    expect(systemBrowserUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(systemBrowserUrl('https://user:pass@example.com/')).toBeNull();
    expect(systemBrowserUrl('about:blank')).toBeNull();
    expect(systemBrowserUrl('file:///C:/secret.txt')).toBeNull();
  });
});

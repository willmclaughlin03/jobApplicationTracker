/**
 * Verify the public homepage's real destinations and safe sample workspace.
 * @jest-environment jsdom
 */
const React = require('react');
const { act } = require('react');
const { createRoot } = require('react-dom/client');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

jest.mock('next/font/local', () => ({ __esModule: true, default: jest.fn().mockReturnValue({ variable: 'test-inter' }) }));

const HomePage = require('../HomePage').default;
const { STATUS_CONFIG } = require('../../../../shared/constants/statuses');
let container;
let root;

/** Mount the actual homepage so assertions cover the shared shell and preview. */
function renderHome() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(React.createElement(HomePage)));
}

/** Dispose of the React tree and DOM after each navigation/content check. */
function cleanup() {
  act(() => root.unmount());
  container.remove();
}

describe('public homepage', () => {
  beforeEach(renderHome);
  afterEach(cleanup);

  it('routes both get-started actions and sign-in to the existing login page', () => {
    const links = [...container.querySelectorAll('a[href="/login"]')];
    expect(links.map(link => link.textContent)).toEqual(['Sign in', 'Get started', 'Get started']);
    expect(container.querySelectorAll('h1')).toHaveLength(1);
  });

  it('gives every in-page navigation link an existing destination', () => {
    const links = [...container.querySelectorAll('a[href^="#"]')];
    expect(links.length).toBeGreaterThanOrEqual(5);
    for (const link of links) {
      expect(container.querySelector(link.getAttribute('href'))).toBeTruthy();
    }
    expect(container.querySelector('a').textContent).toBe('Skip to content');
    expect(container.querySelector('#home-content').getAttribute('tabindex')).toBe('-1');
  });

  it('clearly identifies fictional data and uses the real application statuses', () => {
    const preview = container.querySelector('#dashboard-preview');
    expect(preview.textContent).toContain('Sample data');
    expect(preview.textContent).toContain('fictional applications');
    const rows = preview.querySelectorAll('.home-preview-applications li');
    expect(rows).toHaveLength(3);
    expect([...preview.querySelectorAll('.home-preview-stats dd')].map(cell => cell.textContent)).toEqual(['3', '1', '1']);
    expect([...preview.querySelectorAll('.home-status-badge')].map(badge => badge.textContent)).toEqual([
      STATUS_CONFIG.interviewing.label, STATUS_CONFIG.applied.label, STATUS_CONFIG.offered.label,
    ]);
    expect(preview.querySelectorAll('button, input, a, form')).toHaveLength(0);
    expect(preview.querySelector('[role=img]').getAttribute('aria-label')).toContain('Tuesday, Thursday, and Friday');
  });
});

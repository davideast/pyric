import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
  pretendToBeVisual: true,
  url: 'http://localhost/',
});
const g = globalThis as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.HTMLElement = dom.window.HTMLElement;
g.Element = dom.window.Element;
g.Node = dom.window.Node;
g.IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render } from '@testing-library/react';
import { LiveServiceUnavailable } from '../../src/components/LiveServiceUnavailable.js';

afterEach(() => cleanup());

describe('LiveServiceUnavailable', () => {
  it('renders read-only live-mode copy for Auth', () => {
    const authView = render(<LiveServiceUnavailable view="auth" />);
    expect(authView.container.textContent).toContain('Live mode · Read-only');
    expect(authView.container.textContent).toContain('Auth user listing is unavailable in Live mode');
  });

  it('renders zero-egress live-mode copy with projectId for Crashlytics', () => {
    const view = render(<LiveServiceUnavailable view="crashlytics" projectId="spaces-prod" />);
    const root = view.container.querySelector('[data-pyric-ui="live-service-unavailable"]');
    expect(root?.getAttribute('role')).toBe('status');
    expect(root?.getAttribute('data-live-view')).toBe('crashlytics');
    expect(view.container.textContent).toContain('Live mode · Zero egress');
    expect(view.container.textContent).toContain('silenced locally in Live mode');
    expect(view.container.textContent).toContain('spaces-prod');
  });

  it('renders pass-through live-mode copy for Crashlytics when passThrough is active', () => {
    const view = render(
      <LiveServiceUnavailable view="crashlytics" projectId="spaces-prod" passThrough />,
    );
    expect(view.container.textContent).toContain('Live mode · Pass-through');
    expect(view.container.textContent).toContain('forwarded directly to Firebase');
    expect(view.container.textContent).toContain('spaces-prod');
  });

  it('renders pass-through live-mode copy with projectId for App Check', () => {
    const view = render(<LiveServiceUnavailable view="app-check" projectId="demo-project" />);
    const root = view.container.querySelector('[data-pyric-ui="live-service-unavailable"]');
    expect(root?.getAttribute('role')).toBe('status');
    expect(root?.getAttribute('data-live-view')).toBe('app-check');
    expect(view.container.textContent).toContain('Live mode · Pass-through');
    expect(view.container.textContent).toContain('App Check uses the real Firebase SDK in Live mode');
    expect(view.container.textContent).toContain('demo-project');
  });

  it('renders pass-through live-mode copy with projectId for Messaging', () => {
    const view = render(<LiveServiceUnavailable view="messaging" projectId="demo-project" />);
    const root = view.container.querySelector('[data-pyric-ui="live-service-unavailable"]');
    expect(root?.getAttribute('role')).toBe('status');
    expect(root?.getAttribute('data-live-view')).toBe('messaging');
    expect(view.container.textContent).toContain('Live mode · Pass-through');
    expect(view.container.textContent).toContain('Cloud Messaging uses the real Firebase SDK in Live mode');
    expect(view.container.textContent).toContain('demo-project');
  });

  it('renders read-only live-mode copy with projectId for AI Logic', () => {
    const view = render(<LiveServiceUnavailable view="ai" projectId="demo-project" />);
    const root = view.container.querySelector('[data-pyric-ui="live-service-unavailable"]');
    expect(root?.getAttribute('role')).toBe('status');
    expect(root?.getAttribute('data-live-view')).toBe('ai');
    expect(view.container.textContent).toContain('Live mode · Read-only');
    expect(view.container.textContent).toContain(
      'AI Logic local engine controls are unavailable in Live mode',
    );
    expect(view.container.textContent).toContain('demo-project');
  });
});

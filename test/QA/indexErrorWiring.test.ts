/**
 * Wiring pin for the error pipeline in src/index.ts.
 *
 * The Sentry error handler only receives errors forwarded by handlers
 * registered before it, so it must sit AFTER all route registrations;
 * registered before them (its original position) it was dead code and
 * route errors never reached monitoring. The final error responder
 * must follow it, because Sentry's handler captures and forwards
 * without answering. These assertions read the source and compare
 * registration positions (substrings, not line numbers) so the wiring
 * cannot silently regress to the broken order.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

const SOURCE = readFileSync(join(__dirname, '..', '..', 'src', 'index.ts'), 'utf8');

describe('src/index.ts error pipeline wiring', () => {
  it('does not import or invoke catalog/sample-user seeding during API startup', () => {
    expect(SOURCE).not.toContain('seedDatabase');
  });
  it('registers the Sentry error handler exactly once, after the last route mount', () => {
    expect(SOURCE.split('Sentry.Handlers.errorHandler()')).toHaveLength(2);
    const errorHandlerAt = SOURCE.indexOf('app.use(Sentry.Handlers.errorHandler())');
    const lastRouteAt = Math.max(
      SOURCE.indexOf('app.use(secureRoutes)'),
      SOURCE.indexOf("app.get('/',"),
    );
    expect(errorHandlerAt).toBeGreaterThan(-1);
    expect(lastRouteAt).toBeGreaterThan(-1);
    expect(errorHandlerAt).toBeGreaterThan(lastRouteAt);
  });

  it('registers the final error responder after the Sentry error handler', () => {
    const errorHandlerAt = SOURCE.indexOf('app.use(Sentry.Handlers.errorHandler())');
    const responderAt = SOURCE.indexOf('Final error responder', errorHandlerAt);
    expect(responderAt).toBeGreaterThan(errorHandlerAt);
  });

  it('keeps the request and tracing handlers ahead of the routes', () => {
    const firstRouteAt = SOURCE.indexOf('app.use(adminRoutes)');
    expect(SOURCE.indexOf('Sentry.Handlers.requestHandler()')).toBeGreaterThan(-1);
    expect(SOURCE.indexOf('Sentry.Handlers.requestHandler()')).toBeLessThan(firstRouteAt);
    expect(SOURCE.indexOf('Sentry.Handlers.tracingHandler()')).toBeGreaterThan(-1);
    expect(SOURCE.indexOf('Sentry.Handlers.tracingHandler()')).toBeLessThan(firstRouteAt);
  });
});

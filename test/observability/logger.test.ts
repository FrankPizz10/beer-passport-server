import { Request, Response } from 'express';
import * as Sentry from '@sentry/node';
import {
  logRequestError,
  reportCaughtError,
  requestLogger,
  safeErrorMessage,
  sanitizeSentryEvent,
} from '../../src/observability/logger';

describe('CloudWatch-friendly request logging', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('writes a JSON access event with a request ID and route template', () => {
    const output = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    let finish: (() => void) | undefined;
    const req = { method: 'GET', baseUrl: '', route: { path: '/users/:userId' } } as Request;
    const res = {
      locals: {},
      statusCode: 202,
      setHeader: jest.fn(),
      on: jest.fn((_event: string, callback: () => void) => {
        finish = callback;
      }),
    } as unknown as Response;
    const next = jest.fn();

    requestLogger(req, res, next);
    finish?.();

    const logLine = output.mock.calls
      .map(([line]) => String(line))
      .find(line => line.includes('http_request'));
    expect(logLine).toBeDefined();
    const record = JSON.parse(logLine as string);
    expect(record).toMatchObject({
      level: 'info',
      service: 'beerpassport-server',
      event: 'http_request',
      method: 'GET',
      route: '/users/:userId',
      statusCode: 202,
    });
    expect(record.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.setHeader).toHaveBeenCalledWith('X-Request-Id', record.requestId);
    expect(next).toHaveBeenCalled();
  });

  it('redacts credentials and SQL from error records while retaining stack frames', () => {
    const output = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const error = new Error(
      'Failed postgres://runtime:topsecret@db.example/beerpassport?password=another-secret SELECT email FROM users',
    );
    logRequestError(error, 'request-123');

    const [line] = output.mock.calls[0];
    const record = JSON.parse(String(line));
    expect(record).toMatchObject({ event: 'request_error', requestId: 'request-123' });
    expect(record.error.stack.length).toBeGreaterThan(0);
    expect(line).not.toContain('topsecret');
    expect(line).not.toContain('another-secret');
    expect(line).not.toContain('SELECT email');
  });

  it('redacts bearer and JSON-style credentials and suppresses DDL SQL', () => {
    const message = safeErrorMessage(
      'authorization: Bearer abc.def.ghi; {"password":"hidden"}; CREATE TABLE secret_users',
    );
    expect(message).not.toContain('abc.def.ghi');
    expect(message).not.toContain('hidden');
    expect(message).not.toContain('CREATE TABLE');
  });

  it('removes request payload, headers, cookies, query values and error secrets from Sentry events', () => {
    const event = {
      message: 'token=private-value',
      request: {
        url: 'https://api.example/users?token=private-value',
        headers: { authorization: 'Bearer private-value' },
        cookies: { session: 'private-value' },
        data: { password: 'private-value' },
        query_string: 'token=private-value',
      },
      exception: { values: [{ value: 'password: private-value' }] },
      extra: { sql: 'SELECT * FROM users' },
      breadcrumbs: [
        {
          category: 'http',
          message: 'GET https://api.example/users/secret-user?token=private-value',
          data: { url: 'https://api.example/users/secret-user?token=private-value' },
        },
        {
          category: 'app.action',
          message: 'action started',
          data: {
            action: 'save',
            route: '/users/secret-user',
            query_string: 'token=private-value',
            headers: { authorization: 'Bearer private-value' },
            body: { email: 'user@example.com' },
            token: 'private-value',
          },
        },
        {
          category: 'app.log',
          message: 'GET /users/secret-user?token=private-value',
        },
      ],
    } as unknown as Sentry.Event;

    const sanitized = sanitizeSentryEvent(event);
    expect(sanitized.request?.url).toBeUndefined();
    expect(sanitized.request?.headers).toBeUndefined();
    expect(sanitized.request?.cookies).toBeUndefined();
    expect(sanitized.request?.data).toBeUndefined();
    expect(sanitized.request?.query_string).toBeUndefined();
    expect(sanitized.message).not.toContain('private-value');
    expect(sanitized.exception?.values?.[0].value).not.toContain('private-value');
    expect(sanitized.extra).toBeUndefined();
    expect(sanitized.breadcrumbs).toHaveLength(1);
    expect(sanitized.breadcrumbs?.[0]).toMatchObject({
      category: 'app.action',
      data: { action: 'save' },
    });
    expect(JSON.stringify(sanitized.breadcrumbs)).not.toMatch(
      /secret-user|private-value|user@example\.com/,
    );
  });

  it('reports locally caught errors to Sentry with request correlation', () => {
    const capture = jest.spyOn(Sentry, 'captureException').mockImplementation(() => 'event-id');
    const scope = {
      setLevel: jest.fn(),
      setTag: jest.fn(),
    };
    const withScope = jest
      .spyOn(Sentry, 'withScope')
      .mockImplementation(callback => callback(scope as unknown as Sentry.Scope));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    reportCaughtError(new Error('password: private-value'), 'request-456');

    expect(withScope).toHaveBeenCalled();
    expect(scope.setTag).toHaveBeenCalledWith('request_id', 'request-456');
    expect(capture.mock.calls[0][0].message).toBe('password: [REDACTED]');
  });
});

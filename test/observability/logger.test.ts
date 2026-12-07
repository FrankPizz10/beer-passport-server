import { Request, Response } from 'express';
import * as Sentry from '@sentry/node';
import {
  logRequestError,
  reportCaughtError,
  requestLogger,
  safeErrorMessage,
  sanitizeSentryEvent,
  sanitizeSentryTransaction,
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
      contexts: {
        user: { id: 'private-user-id' },
        trace: {
          trace_id: 'trace-123',
          span_id: 'span-456',
          parent_span_id: 'parent-789',
          op: 'http.server',
          status: 'ok',
          description: 'GET /users/private-user-id?token=private-token',
          tags: { path: '/users/private-user-id', token: 'private-token' },
          data: { url: 'https://api.example/users/private-user-id?token=private-token' },
        },
      },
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
    expect(sanitized.user).toBeUndefined();
    expect(sanitized.contexts?.user).toBeUndefined();
    expect(sanitized.contexts?.trace).toEqual({
      trace_id: 'trace-123',
      span_id: 'span-456',
      parent_span_id: 'parent-789',
      op: 'http.server',
      status: 'ok',
    });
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

  it('sanitizes Sentry transactions, request data, and span descriptions while retaining timing', () => {
    const event = {
      type: 'transaction',
      transaction: 'GET /users/private-user-id?token=private-token',
      request: {
        method: 'GET',
        url: 'https://api.example/users/private-user-id?token=private-token',
        query_string: 'token=private-token',
        data: { email: 'private@example.com' },
      },
      user: { id: 'private-user-id', email: 'private@example.com' },
      contexts: {
        user: { id: 'private-user-id' },
        trace: {
          trace_id: 'trace-abc',
          span_id: 'span-def',
          parent_span_id: 'parent-ghi',
          op: 'http.server',
          status: 'ok',
          description: 'GET /users/private-user-id?token=private-token',
          tags: { user_id: 'private-user-id' },
          data: { url: 'https://api.example/users/private-user-id?token=private-token' },
        },
      },
      tags: { user_id: 'private-user-id' },
      spans: [
        {
          name: 'GET /users/private-user-id?token=private-token',
          description: 'GET https://api.example/users/private-user-id?token=private-token',
          data: { url: 'https://api.example/users/private-user-id?token=private-token' },
          tags: { token: 'private-token' },
          transaction: { name: 'GET /users/private-user-id?token=private-token' },
          op: 'http.client',
          startTimestamp: 1,
          endTimestamp: 2,
        },
      ],
    } as unknown as Sentry.Event;

    const sanitized = sanitizeSentryTransaction(event);
    expect(sanitized.transaction).toBe('http.transaction');
    expect(sanitized.request?.url).toBeUndefined();
    expect(sanitized.request?.data).toBeUndefined();
    expect(sanitized.request?.query_string).toBeUndefined();
    expect(sanitized.user).toBeUndefined();
    expect(sanitized.contexts?.user).toBeUndefined();
    expect(sanitized.contexts?.trace).toEqual({
      trace_id: 'trace-abc',
      span_id: 'span-def',
      parent_span_id: 'parent-ghi',
      op: 'http.server',
      status: 'ok',
    });
    expect(sanitized.tags).toBeUndefined();
    expect(sanitized.spans?.[0]).toMatchObject({
      name: 'operation',
      op: 'http.client',
      startTimestamp: 1,
      endTimestamp: 2,
    });
    expect(sanitized.spans?.[0].description).toBeUndefined();
    expect(sanitized.spans?.[0].data).toEqual({});
    expect(sanitized.spans?.[0].tags).toEqual({});
    expect(sanitized.spans?.[0].transaction).toBeUndefined();
    expect(JSON.stringify(sanitized)).not.toMatch(
      /private-user-id|private-token|private@example\.com/,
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

/**
 * An S3-compatible object store that lives inside the test process.
 *
 * Implements what the storage adapter uses — PutObject, GetObject, HeadObject,
 * DeleteObject, DeleteObjects (multi-delete) and HeadBucket — over plain HTTP
 * on a free loopback port, with both ways of addressing a bucket:
 *
 *   path style          http://127.0.0.1:PORT/<bucket>/<key>
 *   virtual-host style  http://<bucket>.s3.test:PORT/<key>   (see `agent`)
 *
 * Every request must carry a valid AWS Signature Version 4 for the configured
 * credentials; anything else is refused with 403, as a real store would. So a
 * test that passes against this server proves the adapter's requests are
 * well-formed, not merely that it called the SDK.
 */
import crypto from 'node:crypto';
import http from 'node:http';

function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function xmlUnescape(value) {
  return String(value)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, '&');
}

function errorXml(code, message) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>${xmlEscape(message)}</Message><RequestId>test</RequestId></Error>`;
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Recompute the request's SigV4 signature. Returns null when it is valid, else why it is not. */
function signatureProblem(req, body, { accessKeyId, secretAccessKey }) {
  const authorization = req.headers.authorization || '';
  const match = authorization.match(
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]{64})$/,
  );
  if (!match) return 'missing or malformed Authorization header';
  const [, keyId, date, region, signedHeaders, signature] = match;
  if (keyId !== accessKeyId) return 'unknown access key';

  const amzDate = req.headers['x-amz-date'];
  if (!amzDate || !amzDate.startsWith(date)) return 'x-amz-date missing or inconsistent with the credential scope';

  const payloadHash = req.headers['x-amz-content-sha256'];
  if (!payloadHash) return 'x-amz-content-sha256 missing';
  if (payloadHash !== 'UNSIGNED-PAYLOAD' && !payloadHash.startsWith('STREAMING-') && payloadHash !== sha256Hex(body)) {
    return 'x-amz-content-sha256 does not match the body';
  }

  const headerNames = signedHeaders.split(';');
  if (!headerNames.includes('host')) return 'host header is not signed';
  const canonicalHeaders = headerNames
    .map((name) => `${name}:${String(req.headers[name] ?? '').trim().replace(/\s+/g, ' ')}\n`)
    .join('');

  const [rawPath, rawQuery = ''] = req.url.split('?');
  const canonicalQuery = rawQuery
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const index = pair.indexOf('=');
      return index === -1 ? [pair, ''] : [pair.slice(0, index), pair.slice(index + 1)];
    })
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : av > bv ? 1 : 0) : a < b ? -1 : 1))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');

  const canonicalRequest = [req.method, rawPath, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${date}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), region), 's3'), 'aws4_request');
  const expected = hmac(signingKey, stringToSign).toString('hex');
  return expected === signature ? null : 'signature does not match';
}

/**
 * @param {object} [options]
 * @param {string} [options.bucket]
 * @param {string} [options.accessKeyId]
 * @param {string} [options.secretAccessKey]
 */
export async function startFakeS3({
  bucket = 'test-bucket',
  accessKeyId = 'test-access-key',
  secretAccessKey = 'test-secret-key',
} = {}) {
  /** @type {Map<string, { body: Buffer, contentType: string }>} */
  const objects = new Map();
  /** Every request that reached the server, oldest first. */
  const requests = [];
  const state = { failures: [], multiDelete: true };

  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (part) => parts.push(part));
    req.on('end', () => {
      const body = Buffer.concat(parts);
      const host = String(req.headers.host || '');
      const [rawPath, rawQuery = ''] = req.url.split('?');
      const query = new URLSearchParams(rawQuery);

      // Which bucket, and how was it named?
      let style;
      let requestBucket;
      let keyPath;
      if (host.startsWith(`${bucket}.`)) {
        style = 'virtual';
        requestBucket = bucket;
        keyPath = rawPath.slice(1);
      } else {
        style = 'path';
        const [, first = '', ...rest] = rawPath.split('/');
        requestBucket = decodeURIComponent(first);
        keyPath = rest.join('/');
      }
      const key = keyPath.split('/').map(decodeURIComponent).join('/');

      const record = {
        method: req.method,
        url: req.url,
        host,
        style,
        bucket: requestBucket,
        key,
        headers: req.headers,
        body,
        operation: null,
        status: null,
      };
      requests.push(record);

      const reply = (status, payload = '', headers = {}) => {
        record.status = status;
        const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
        res.writeHead(status, {
          'x-amz-request-id': 'test',
          'Content-Length': req.method === 'HEAD' ? (headers['Content-Length'] ?? 0) : data.length,
          ...(data.length && !headers['Content-Type'] ? { 'Content-Type': 'application/xml' } : {}),
          ...headers,
        });
        res.end(req.method === 'HEAD' ? undefined : data);
      };

      const problem = signatureProblem(req, body, { accessKeyId, secretAccessKey });
      if (problem) {
        record.operation = 'rejected';
        record.signatureProblem = problem;
        return reply(403, errorXml('SignatureDoesNotMatch', problem));
      }

      if (state.failures.length > 0) {
        const failure = state.failures.shift();
        record.operation = 'failed';
        return reply(failure.status, errorXml(failure.code, 'injected failure'));
      }

      if (requestBucket !== bucket) {
        record.operation = 'unknown-bucket';
        return reply(404, errorXml('NoSuchBucket', 'The specified bucket does not exist'));
      }

      // Bucket-level operations
      if (key === '') {
        if (req.method === 'HEAD') {
          record.operation = 'HeadBucket';
          return reply(200);
        }
        if (req.method === 'POST' && query.has('delete')) {
          record.operation = 'DeleteObjects';
          if (!state.multiDelete) {
            return reply(501, errorXml('NotImplemented', 'Multi-object delete is not supported'));
          }
          const keys = [...body.toString('utf8').matchAll(/<Key>([\s\S]*?)<\/Key>/g)].map((m) => xmlUnescape(m[1]));
          record.keys = keys;
          for (const each of keys) objects.delete(each);
          const quiet = /<Quiet>\s*true\s*<\/Quiet>/.test(body.toString('utf8'));
          const deleted = quiet ? '' : keys.map((each) => `<Deleted><Key>${xmlEscape(each)}</Key></Deleted>`).join('');
          return reply(200, `<?xml version="1.0" encoding="UTF-8"?>\n<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${deleted}</DeleteResult>`);
        }
        record.operation = 'unsupported';
        return reply(405, errorXml('MethodNotAllowed', 'Not supported by the fake'));
      }

      // Object-level operations
      if (req.method === 'PUT') {
        record.operation = 'PutObject';
        objects.set(key, { body, contentType: req.headers['content-type'] || 'binary/octet-stream' });
        return reply(200, '', { ETag: `"${crypto.createHash('md5').update(body).digest('hex')}"` });
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        record.operation = req.method === 'GET' ? 'GetObject' : 'HeadObject';
        const object = objects.get(key);
        if (!object) return reply(404, errorXml('NoSuchKey', 'The specified key does not exist.'));
        return reply(200, object.body, {
          'Content-Type': object.contentType,
          'Content-Length': object.body.length,
          ETag: `"${crypto.createHash('md5').update(object.body).digest('hex')}"`,
        });
      }
      if (req.method === 'DELETE') {
        record.operation = 'DeleteObject';
        objects.delete(key);
        return reply(204);
      }

      record.operation = 'unsupported';
      return reply(405, errorXml('MethodNotAllowed', 'Not supported by the fake'));
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();

  // Virtual-host addressing puts the bucket in the host name. This agent sends
  // every host name to the loopback server, so no DNS entry is needed for it.
  const agent = new http.Agent({
    keepAlive: false,
    lookup: (hostname, options, callback) => {
      if (options && options.all) return callback(null, [{ address: '127.0.0.1', family: 4 }]);
      return callback(null, '127.0.0.1', 4);
    },
  });

  return {
    bucket,
    accessKeyId,
    secretAccessKey,
    port,
    /** Endpoint for path-style addressing. */
    endpoint: `http://127.0.0.1:${port}`,
    /** Endpoint for virtual-host addressing; use together with `agent`. */
    virtualHostEndpoint: `http://s3.test:${port}`,
    agent,
    objects,
    requests,
    /** Answer the next `count` requests with an error instead of handling them. */
    failNext(count = 1, { status = 503, code = 'ServiceUnavailable' } = {}) {
      for (let i = 0; i < count; i += 1) state.failures.push({ status, code });
    },
    /** Behave like a store that does not implement multi-object delete. */
    disableMultiDelete() {
      state.multiDelete = false;
    },
    reset() {
      objects.clear();
      requests.length = 0;
      state.failures.length = 0;
      state.multiDelete = true;
    },
    async stop() {
      agent.destroy();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

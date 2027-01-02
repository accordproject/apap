import express, { type ErrorRequestHandler } from 'express';

/**
 * Maximum size of a REST JSON request body. Protocol payloads can carry
 * base64 blobs (`Agreement.attachments`, `Signature[].signatureImage`,
 * `Template.logo`) and large template models/logic, so Express's default
 * 100 KiB limit rejects valid requests. Match the 10 MB ceiling used for raw
 * `.cta` uploads on `POST /templates/archive`.
 *
 * `/a2a` is mounted before this parser and keeps its own 1 MB limit.
 */
export const REST_JSON_BODY_LIMIT = '10mb';

/** JSON body parser shared by REST write routes. */
export const restJsonBodyParser = express.json({ limit: REST_JSON_BODY_LIMIT });

/** JSON-RPC 2.0 code for a request body that is not valid JSON. */
const JSON_RPC_PARSE_ERROR = -32700;

/**
 * Answers a malformed JSON body on a JSON-RPC route (`/a2a`, `/mcp`) with a
 * JSON-RPC parse error instead of the REST error shape (#638). Register it
 * directly after the JSON body parser. Other errors, such as the 413 for an
 * oversized body, go on to the next error handler.
 */
export const jsonRpcParseErrorHandler: ErrorRequestHandler = (err, _req, res, next) => {
    if (err?.type !== 'entity.parse.failed') {
        return next(err);
    }
    res.status(400).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: JSON_RPC_PARSE_ERROR, message: 'Invalid JSON payload.' },
    });
};

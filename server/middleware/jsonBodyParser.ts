import express from 'express';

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

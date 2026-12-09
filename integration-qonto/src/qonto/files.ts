import type { IntegrationContext } from '@invoiceleaf/integration-sdk';
import { trimToUndefined } from '@invoiceleaf/integration-sdk';
import type { QontoIntegrationConfig } from '../types.js';
import type { QontoAttachment, QontoClient } from './client.js';
import { SYSTEM } from './connection.js';

/**
 * Both triggers record their imports under the Qonto attachment ID. A file
 * attached to a transaction that also shows up as a supplier invoice has one
 * attachment ID (supplier invoices reference it in `attachment_id`), so it
 * is imported once, by whichever trigger sees it first.
 */
export const ENTITY_ATTACHMENT = 'attachment';

/** Qonto accepts PDF, JPEG and PNG uploads; InvoiceLeaf's OCR pipeline reads the same three. */
const SUPPORTED_CONTENT_TYPES: Record<string, { contentType: string; extension: string }> = {
  'application/pdf': { contentType: 'application/pdf', extension: 'pdf' },
  'image/jpeg': { contentType: 'image/jpeg', extension: 'jpg' },
  'image/jpg': { contentType: 'image/jpeg', extension: 'jpg' },
  'image/png': { contentType: 'image/png', extension: 'png' },
};

const SUPPORTED_EXTENSIONS: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
};

export type FileImportOutcome = 'imported' | 'duplicate' | 'unsupported';

export interface FileImportRequest {
  attachmentId: string;
  /** Metadata embedded in a listing; fetched with `GET /v2/attachments/{id}` when absent or without URL. */
  attachment?: QontoAttachment;
  externalRef: string;
  description: string;
  metadata: Record<string, unknown>;
}

/**
 * Resolve the content type from Qonto's `file_content_type`, falling back to
 * the file extension only when Qonto sends no specific type.
 */
export function resolveFileType(
  contentType: string | undefined,
  fileName: string | undefined
): { contentType: string; extension: string } | undefined {
  const normalized = trimToUndefined(contentType)?.toLowerCase().split(';')[0]?.trim();
  if (normalized && normalized !== 'application/octet-stream') {
    return SUPPORTED_CONTENT_TYPES[normalized];
  }
  const extension = trimToUndefined(fileName)?.toLowerCase().split('.').pop();
  const byExtension = extension ? SUPPORTED_EXTENSIONS[extension] : undefined;
  return byExtension ? SUPPORTED_CONTENT_TYPES[byExtension] : undefined;
}

export async function isAttachmentImported(
  context: IntegrationContext<QontoIntegrationConfig>,
  attachmentId: string
): Promise<boolean> {
  const existing = await context.mappings.findByExternal({
    system: SYSTEM,
    entity: ENTITY_ATTACHMENT,
    externalId: attachmentId,
  });
  return Boolean(existing?.localId);
}

/**
 * Download one Qonto attachment and import it as a document through the
 * OCR pipeline. Deduplicated by the attachment mapping and by `externalRef`.
 */
export async function importAttachmentFile(
  context: IntegrationContext<QontoIntegrationConfig>,
  client: QontoClient,
  request: FileImportRequest
): Promise<FileImportOutcome> {
  if (await isAttachmentImported(context, request.attachmentId)) {
    return 'duplicate';
  }

  let attachment = request.attachment;
  if (attachment && !resolveFileType(attachment.file_content_type, attachment.file_name)) {
    return 'unsupported';
  }
  if (!trimToUndefined(attachment?.url)) {
    attachment = await client.getAttachment(request.attachmentId);
  }
  const fileType = resolveFileType(attachment?.file_content_type, attachment?.file_name);
  if (!fileType) {
    return 'unsupported';
  }
  const url = trimToUndefined(attachment?.url);
  if (!url) {
    throw new Error(`Qonto attachment ${request.attachmentId} has no download URL.`);
  }

  const contentBase64 = await client.downloadFile(url);
  const fileName = trimToUndefined(attachment?.file_name) ?? `qonto-${request.attachmentId}.${fileType.extension}`;

  const result = await context.data.importDocument({
    fileName,
    contentType: fileType.contentType,
    contentBase64,
    source: SYSTEM,
    description: request.description,
    externalRef: request.externalRef,
  });

  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_ATTACHMENT,
    localId: result.documentId,
    externalId: request.attachmentId,
    metadata: {
      ...request.metadata,
      fileName,
      duplicate: result.duplicate,
    },
  });

  await context.data.patchDocumentIntegrationMeta({
    documentId: result.documentId,
    system: SYSTEM,
    externalId: request.attachmentId,
    status: 'synced',
    lastSyncedAt: new Date().toISOString(),
    metadata: {
      ...request.metadata,
      direction: 'inbound',
      duplicate: result.duplicate,
    },
  });

  return result.duplicate ? 'duplicate' : 'imported';
}

import { randomUUID } from 'node:crypto';
import type { InstanceDataPort, InstanceDocument } from '../ports/index.js';
import { toSafeSlug, withWriteLock } from './fsUtils.js';
import { getRequestAuthContext, type RequestAuthContext } from './supabaseContext.js';

interface InstanceDocumentRow {
  collection: string;
  doc_id: string;
  data: unknown;
  updated_at: string;
}

function requireAuthContext(): RequestAuthContext {
  const ctx = getRequestAuthContext();
  if (!ctx) {
    throw new Error('Contexto de autenticação ausente para acesso ao InstanceStore Supabase.');
  }
  return ctx;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function rowToInstanceDocument(row: InstanceDocumentRow): InstanceDocument {
  const base = isPlainObject(row.data) ? row.data : {};
  const updatedAt =
    typeof base.updatedAt === 'string' && base.updatedAt.trim().length > 0
      ? base.updatedAt
      : row.updated_at || new Date().toISOString();
  return {
    ...base,
    id: row.doc_id,
    updatedAt,
  };
}

export class SupabaseInstanceStore implements InstanceDataPort {
  async query(
    appId: string,
    collection: string,
    filter?: Record<string, unknown>,
  ): Promise<InstanceDocument[]> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');
    const safeCollection = collection.trim();
    if (!safeCollection) return [];

    const { data, error } = await ctx.supabase
      .from('instance_documents')
      .select('collection, doc_id, data, updated_at')
      .eq('user_id', ctx.userId)
      .eq('app_id', safeAppId)
      .eq('collection', safeCollection)
      .order('updated_at', { ascending: true });

    if (error) {
      throw new Error(`Erro ao consultar coleção "${safeCollection}": ${error.message}`);
    }

    const items = ((data ?? []) as InstanceDocumentRow[]).map(rowToInstanceDocument);

    if (!filter || Object.keys(filter).length === 0) {
      return items;
    }

    return items.filter((doc) => {
      for (const [key, expected] of Object.entries(filter)) {
        if (expected === undefined) continue;
        if (key === '$search' && typeof expected === 'string') {
          const needle = expected.trim().toLowerCase();
          if (!needle) continue;
          const haystack = Object.values(doc)
            .filter((v) => typeof v === 'string' || typeof v === 'number')
            .map((v) => String(v).toLowerCase())
            .join(' ');
          if (!haystack.includes(needle)) return false;
          continue;
        }
        if (doc[key] !== expected) return false;
      }
      return true;
    });
  }

  async upsert(
    appId: string,
    collection: string,
    doc: Record<string, unknown>,
  ): Promise<InstanceDocument> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');
    const safeCollection = collection.trim();
    if (!safeCollection) {
      throw new Error('Collection name is required');
    }

    return withWriteLock(`sb:${ctx.userId}:instance:${safeAppId}`, async () => {
      const rawId = typeof doc.id === 'string' && doc.id.trim().length > 0 ? doc.id.trim() : '';
      const id = rawId || randomUUID();
      const now = new Date().toISOString();

      let existingBase: Record<string, unknown> = {};
      if (rawId) {
        const { data: existingRow } = await ctx.supabase
          .from('instance_documents')
          .select('data')
          .eq('user_id', ctx.userId)
          .eq('app_id', safeAppId)
          .eq('collection', safeCollection)
          .eq('doc_id', id)
          .maybeSingle();

        if (existingRow && isPlainObject(existingRow.data)) {
          existingBase = existingRow.data;
        }
      }

      const nextDoc: InstanceDocument = {
        ...existingBase,
        ...doc,
        id,
        updatedAt: now,
      };

      const { error } = await ctx.supabase.from('instance_documents').upsert(
        {
          user_id: ctx.userId,
          app_id: safeAppId,
          collection: safeCollection,
          doc_id: id,
          data: nextDoc,
          updated_at: now,
        },
        { onConflict: 'user_id,app_id,collection,doc_id' },
      );

      if (error) {
        throw new Error(`Erro ao salvar documento em "${safeCollection}": ${error.message}`);
      }

      return nextDoc;
    });
  }

  async delete(appId: string, collection: string, id: string): Promise<boolean> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');
    const safeCollection = collection.trim();
    if (!safeCollection || !id) return false;

    return withWriteLock(`sb:${ctx.userId}:instance:${safeAppId}`, async () => {
      const { data, error } = await ctx.supabase
        .from('instance_documents')
        .delete()
        .eq('user_id', ctx.userId)
        .eq('app_id', safeAppId)
        .eq('collection', safeCollection)
        .eq('doc_id', id)
        .select('doc_id');

      if (error) {
        throw new Error(`Erro ao remover documento em "${safeCollection}": ${error.message}`);
      }

      return (data?.length ?? 0) > 0;
    });
  }

  async seedIfEmpty(
    appId: string,
    seedData: Record<string, Array<Record<string, unknown>>>,
  ): Promise<void> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');

    await withWriteLock(`sb:${ctx.userId}:instance:${safeAppId}`, async () => {
      const { data: existingRows, error: queryError } = await ctx.supabase
        .from('instance_documents')
        .select('collection')
        .eq('user_id', ctx.userId)
        .eq('app_id', safeAppId);

      if (queryError) {
        throw new Error(`Erro ao verificar coleções do app (${safeAppId}): ${queryError.message}`);
      }

      const nonEmptyCollections = new Set<string>(
        ((existingRows ?? []) as Array<{ collection: string }>).map((r) => r.collection),
      );

      const now = new Date().toISOString();
      const rowsToInsert: Array<{
        user_id: string;
        app_id: string;
        collection: string;
        doc_id: string;
        data: InstanceDocument;
        updated_at: string;
      }> = [];

      for (const [collectionName, docs] of Object.entries(seedData)) {
        const cleanCollection = collectionName.trim();
        if (!cleanCollection || !Array.isArray(docs) || docs.length === 0) continue;
        if (nonEmptyCollections.has(cleanCollection)) continue;

        for (const doc of docs) {
          const docId =
            typeof doc.id === 'string' && doc.id.trim().length > 0 ? doc.id.trim() : randomUUID();
          const updatedAt = typeof doc.updatedAt === 'string' ? doc.updatedAt : now;
          const nextDoc: InstanceDocument = {
            ...doc,
            id: docId,
            updatedAt,
          };
          rowsToInsert.push({
            user_id: ctx.userId,
            app_id: safeAppId,
            collection: cleanCollection,
            doc_id: docId,
            data: nextDoc,
            updated_at: updatedAt,
          });
        }
      }

      if (rowsToInsert.length > 0) {
        const { error: upsertError } = await ctx.supabase
          .from('instance_documents')
          .upsert(rowsToInsert, { onConflict: 'user_id,app_id,collection,doc_id' });

        if (upsertError) {
          throw new Error(`Erro ao popular dados iniciais (${safeAppId}): ${upsertError.message}`);
        }
      }
    });
  }

  async getSchemaSample(appId: string): Promise<Record<string, InstanceDocument[]>> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');

    const { data, error } = await ctx.supabase
      .from('instance_documents')
      .select('collection, doc_id, data, updated_at')
      .eq('user_id', ctx.userId)
      .eq('app_id', safeAppId)
      .order('updated_at', { ascending: true });

    if (error) {
      throw new Error(`Erro ao ler amostra de esquema (${safeAppId}): ${error.message}`);
    }

    const sample: Record<string, InstanceDocument[]> = {};
    for (const row of (data ?? []) as InstanceDocumentRow[]) {
      const bucket = sample[row.collection] ?? [];
      if (bucket.length < 3) {
        bucket.push(rowToInstanceDocument(row));
        sample[row.collection] = bucket;
      }
    }
    return sample;
  }
}

export const supabaseInstanceStore = new SupabaseInstanceStore();

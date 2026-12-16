import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { InstanceDataPort, InstanceDocument } from '../ports/index.js';
import {
  atomicWriteFile,
  resolveSafeWorkspacePath,
  toSafeSlug,
  withWriteLock,
} from './fsUtils.js';
import { shouldUseCloudStorage } from './supabaseContext.js';
import { supabaseInstanceStore } from './supabaseInstanceStore.js';

type CollectionsFile = Record<string, InstanceDocument[]>;

export class JsonFileInstanceStore implements InstanceDataPort {
  private collectionsFilePath(appId: string): string {
    const safeAppId = toSafeSlug(appId, 'app');
    return resolveSafeWorkspacePath(`instances/${safeAppId}-default/data/collections.json`);
  }

  private async readCollections(appId: string): Promise<CollectionsFile> {
    try {
      const raw = await readFile(this.collectionsFilePath(appId), 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as CollectionsFile;
      }
      return {};
    } catch {
      return {};
    }
  }

  private async writeCollections(appId: string, data: CollectionsFile): Promise<void> {
    await atomicWriteFile(
      this.collectionsFilePath(appId),
      JSON.stringify(data, null, 2) + '\n',
    );
  }

  async query(
    appId: string,
    collection: string,
    filter?: Record<string, unknown>,
  ): Promise<InstanceDocument[]> {
    const safeCollection = collection.trim();
    if (!safeCollection) return [];
    const data = await this.readCollections(appId);
    const items = Array.isArray(data[safeCollection]) ? data[safeCollection] : [];

    if (!filter || Object.keys(filter).length === 0) {
      return [...items];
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
    const safeAppId = toSafeSlug(appId, 'app');
    const safeCollection = collection.trim();
    if (!safeCollection) {
      throw new Error('Collection name is required');
    }

    return withWriteLock(`instance:${safeAppId}`, async () => {
      const data = await this.readCollections(safeAppId);
      const items = Array.isArray(data[safeCollection]) ? [...data[safeCollection]] : [];

      const rawId = typeof doc.id === 'string' && doc.id.trim().length > 0 ? doc.id.trim() : '';
      const id = rawId || randomUUID();
      const now = new Date().toISOString();

      const existingIdx = items.findIndex((item) => item.id === id);
      const nextDoc: InstanceDocument = {
        ...(existingIdx >= 0 ? items[existingIdx] : {}),
        ...doc,
        id,
        updatedAt: now,
      };

      if (existingIdx >= 0) {
        items[existingIdx] = nextDoc;
      } else {
        items.push(nextDoc);
      }

      data[safeCollection] = items;
      await this.writeCollections(safeAppId, data);
      return nextDoc;
    });
  }

  async delete(appId: string, collection: string, id: string): Promise<boolean> {
    const safeAppId = toSafeSlug(appId, 'app');
    const safeCollection = collection.trim();
    if (!safeCollection || !id) return false;

    return withWriteLock(`instance:${safeAppId}`, async () => {
      const data = await this.readCollections(safeAppId);
      const items = Array.isArray(data[safeCollection]) ? data[safeCollection] : [];
      const nextItems = items.filter((item) => item.id !== id);
      if (nextItems.length === items.length) {
        return false;
      }
      data[safeCollection] = nextItems;
      await this.writeCollections(safeAppId, data);
      return true;
    });
  }

  async seedIfEmpty(
    appId: string,
    seedData: Record<string, Array<Record<string, unknown>>>,
  ): Promise<void> {
    const safeAppId = toSafeSlug(appId, 'app');
    await withWriteLock(`instance:${safeAppId}`, async () => {
      const data = await this.readCollections(safeAppId);
      let changed = false;
      const now = new Date().toISOString();

      for (const [collectionName, docs] of Object.entries(seedData)) {
        if (!Array.isArray(docs) || docs.length === 0) continue;
        const existing = data[collectionName];
        if (Array.isArray(existing) && existing.length > 0) continue;

        data[collectionName] = docs.map((doc) => ({
          ...doc,
          id:
            typeof doc.id === 'string' && doc.id.trim().length > 0
              ? doc.id.trim()
              : randomUUID(),
          updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : now,
        }));
        changed = true;
      }

      if (changed) {
        await this.writeCollections(safeAppId, data);
      }
    });
  }

  async getSchemaSample(appId: string): Promise<Record<string, InstanceDocument[]>> {
    const data = await this.readCollections(appId);
    const sample: Record<string, InstanceDocument[]> = {};
    for (const [collectionName, items] of Object.entries(data)) {
      if (Array.isArray(items)) {
        sample[collectionName] = items.slice(0, 3);
      }
    }
    return sample;
  }
}

export const localInstanceStore = new JsonFileInstanceStore();

class DelegatingInstanceStore implements InstanceDataPort {
  private target(): InstanceDataPort {
    return shouldUseCloudStorage() ? supabaseInstanceStore : localInstanceStore;
  }

  query(
    appId: string,
    collection: string,
    filter?: Record<string, unknown>,
  ): Promise<InstanceDocument[]> {
    return this.target().query(appId, collection, filter);
  }

  upsert(
    appId: string,
    collection: string,
    doc: Record<string, unknown>,
  ): Promise<InstanceDocument> {
    return this.target().upsert(appId, collection, doc);
  }

  delete(appId: string, collection: string, id: string): Promise<boolean> {
    return this.target().delete(appId, collection, id);
  }

  seedIfEmpty(
    appId: string,
    seedData: Record<string, Array<Record<string, unknown>>>,
  ): Promise<void> {
    return this.target().seedIfEmpty(appId, seedData);
  }

  getSchemaSample(appId: string): Promise<Record<string, InstanceDocument[]>> {
    return this.target().getSchemaSample(appId);
  }
}

export const instanceStore: InstanceDataPort = new DelegatingInstanceStore();

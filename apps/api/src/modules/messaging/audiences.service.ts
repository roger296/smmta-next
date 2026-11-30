/**
 * Saved audiences (docs/messaging/SPEC.md 5.5): a named rule tree that a
 * campaign, another audience or Claude can use by name — "Filament customers
 * who never bought clothes". Saving checks the tree compiles, so a saved
 * audience never names a shop or audience that does not exist, and never
 * includes itself.
 */
import { asc, eq } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { messageAudiences, type MessageAudience } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { getEmailSettings } from '../email/services/settings.service.js';
import { policyFrom } from '../email/services/audience.service.js';
import { AudienceRuleError, compileTree, describeTree, parseTree, type AudienceNode } from './audience-rules.js';

export interface AudienceInput {
  name: string;
  description?: string | null;
  tree: unknown;
}

export type SavedAudience = MessageAudience & { summary: string };

const withSummary = (a: MessageAudience): SavedAudience => {
  let summary: string;
  try {
    summary = describeTree(parseTree(a.tree));
  } catch {
    summary = '(rules no longer valid)';
  }
  return { ...a, summary };
};

export class AudiencesService {
  private db = getDb();

  async list(): Promise<SavedAudience[]> {
    return (await this.db.select().from(messageAudiences).orderBy(asc(messageAudiences.name))).map(withSummary);
  }

  async get(id: string): Promise<SavedAudience | undefined> {
    const [a] = await this.db.select().from(messageAudiences).where(eq(messageAudiences.id, id));
    return a ? withSummary(a) : undefined;
  }

  /** Check a tree compiles. `self` is the audience being saved, so a tree
   *  that refers back to it (directly or through another) is refused. */
  async validate(tree: unknown, self?: { id?: string; name: string }): Promise<AudienceNode> {
    const parsed = parseTree(tree);
    const policy = policyFrom(await getEmailSettings());
    await compileTree(parsed, {
      now: new Date(),
      halfLifeDays: policy.halfLifeDays,
      threshold: policy.threshold,
      visiting: self ? [self.name, ...(self.id ? [self.id] : [])] : [],
    });
    return parsed;
  }

  async create(input: AudienceInput, actor: string): Promise<SavedAudience> {
    const name = input.name.trim();
    if (!name) throw new AudienceRuleError('an audience needs a name');
    const [clash] = await this.db.select({ id: messageAudiences.id }).from(messageAudiences).where(eq(messageAudiences.name, name));
    if (clash) throw new AudienceRuleError(`an audience called "${name}" already exists`);
    const tree = await this.validate(input.tree, { name });
    const [row] = await this.db
      .insert(messageAudiences)
      .values({ companyId: getSingletonCompanyId(), name, description: input.description ?? null, tree: tree as Record<string, unknown>, createdBy: actor })
      .returning();
    return withSummary(row!);
  }

  async update(id: string, patch: Partial<AudienceInput>): Promise<SavedAudience> {
    const current = await this.get(id);
    if (!current) throw new AudienceRuleError('no audience with that id');
    const name = patch.name?.trim() || current.name;
    if (name !== current.name) {
      const [clash] = await this.db.select({ id: messageAudiences.id }).from(messageAudiences).where(eq(messageAudiences.name, name));
      if (clash) throw new AudienceRuleError(`an audience called "${name}" already exists`);
    }
    // Check under both names: other audiences may still use the old one.
    const tree = await this.validate(patch.tree ?? current.tree, { id, name: current.name });
    if (name !== current.name) await this.validate(tree, { id, name });
    const [row] = await this.db
      .update(messageAudiences)
      .set({
        name,
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        tree: tree as Record<string, unknown>,
        updatedAt: new Date(),
      })
      .where(eq(messageAudiences.id, id))
      .returning();
    return withSummary(row!);
  }

  /** Delete, unless another audience uses it. */
  async remove(id: string): Promise<void> {
    const current = await this.get(id);
    if (!current) throw new AudienceRuleError('no audience with that id');
    for (const other of await this.list()) {
      if (other.id === id) continue;
      if (mentions(other.tree, [id, current.name])) throw new AudienceRuleError(`"${other.name}" uses this audience; change it first`);
    }
    await this.db.delete(messageAudiences).where(eq(messageAudiences.id, id));
  }
}

/** Whether a tree names one of these audiences (by id or name). */
function mentions(node: unknown, refs: string[]): boolean {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((n) => mentions(n, refs));
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === 'audience' && typeof v === 'string' && refs.includes(v)) return true;
    if (mentions(v, refs)) return true;
  }
  return false;
}

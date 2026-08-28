import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import type { FullContext } from '../app.js';
import { requireAuth, requireCsrf } from '../auth.js';
import { extractSafeZip, ArchiveError } from '../archive.js';
import { getAiProfile } from '../repos/ai-profiles.js';
import { getProviderConnection } from '../repos/providers.js';
import { createProject } from '../repos/projects.js';
import { createRun, finalizeRun, type RunRow } from '../repos/runs.js';
import { addArtifact } from '../repos/artifacts.js';
import { audit } from '../audit.js';

const slugPattern = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function registerConversionRoutes(app: FastifyInstance, ctx: FullContext): void {
  const auth = requireAuth(ctx); const csrf = requireCsrf(ctx);

  app.post('/api/v1/conversions', { preHandler: [auth, csrf] }, async (req, reply) => {
    if (!req.isMultipart()) return reply.code(415).send({ code: 'multipart_required', message: 'Submit a multipart form with one ZIP file' });
    const fields: Record<string, string> = {};
    const uploadId = randomUUID();
    const uploadsRoot = resolve(ctx.env.DATA_DIR, 'uploads');
    const stagedZip = join(uploadsRoot, `${uploadId}.zip`);
    let fileSeen = false;
    let created: { projectId: string; run: RunRow; workspace: string } | undefined;
    try {
      for await (const part of req.parts({ limits: { files: 1, fields: 12, parts: 13, fileSize: ctx.env.MAX_UPLOAD_BYTES } })) {
        if (part.type === 'file') {
          if (fileSeen || part.fieldname !== 'archive') {
            part.file.resume();
            throw new ArchiveError('Provide exactly one ZIP file named archive');
          }
          fileSeen = true;
          if (part.mimetype !== 'application/zip' && !part.filename.toLowerCase().endsWith('.zip')) {
            part.file.resume();
            throw new ArchiveError('archive must be a ZIP file');
          }
          mkdirSync(uploadsRoot, { recursive: true, mode: 0o700 });
          await pipeline(part.file, createWriteStream(stagedZip, { mode: 0o600, flags: 'wx' }));
          if (part.file.truncated) throw new ArchiveError(`archive exceeds ${ctx.env.MAX_UPLOAD_BYTES} byte upload limit`);
        } else {
          fields[part.fieldname] = String(part.value);
        }
      }
      if (!fileSeen) throw new ArchiveError('archive file is required');
      const slug = fields.projectSlug?.trim();
      const name = fields.projectName?.trim();
      const aiProfileId = fields.aiProfileId?.trim();
      const githubConnectionId = fields.githubConnectionId?.trim();
      const cloudflareConnectionId = fields.cloudflareConnectionId?.trim();
      if (!slug || !slugPattern.test(slug) || !name || !aiProfileId || !githubConnectionId || !cloudflareConnectionId) throw new ArchiveError('projectSlug, projectName, aiProfileId, githubConnectionId, and cloudflareConnectionId are required');
      if (!getAiProfile(ctx.db, aiProfileId)) return reply.code(400).send({ code: 'invalid_ai_profile', message: 'AI profile not found' });
      const github = getProviderConnection(ctx.db, githubConnectionId); const cloudflare = getProviderConnection(ctx.db, cloudflareConnectionId);
      if (!github || !github.enabled || github.provider !== 'github' || !cloudflare || !cloudflare.enabled || cloudflare.provider !== 'cloudflare') return reply.code(400).send({ code: 'invalid_provider_connection', message: 'Select enabled GitHub and Cloudflare provider connections' });

      const project = createProject(ctx.db, { slug, name, status: 'draft' });
      let run: RunRow;
      try {
        run = createRun(ctx.db, {
          projectId: project.id, targetId: null, kind: 'conversion', triggerSource: 'api',
          concurrencyKey: `conversion:${project.id}`, logPath: '',
          request: { aiProfileId, githubConnectionId, cloudflareConnectionId, workerSlug: fields.workerSlug?.trim() || slug, customDomain: fields.customDomain?.trim() || null, repositoryMode: fields.repositoryMode?.trim() || 'new', autoDeploy: fields.autoDeploy === 'true', promptVersion: 'v1', source: 'zip_upload' },
          priority: 50,
        });
      } catch (error) {
        // project has no dependent history if run creation fails (usually a
        // duplicate slug), so this local cleanup is safe and scoped.
        ctx.db.prepare('DELETE FROM projects WHERE id = ?').run(project.id);
        throw error;
      }
      const workspace = join(resolve(ctx.env.DATA_DIR, 'workspaces'), run.id);
      created = { projectId: project.id, run, workspace };
      const source = join(workspace, 'source');
      mkdirSync(workspace, { recursive: true, mode: 0o700 });
      const zipPath = join(workspace, 'upload.zip');
      // A rename could cross filesystems in unusual deployments; stream copy
      // has already completed and the staged path is inside DATA_DIR.
      await pipeline(createReadStream(stagedZip), createWriteStream(zipPath, { mode: 0o600, flags: 'wx' }));
      const digest = createHash('sha256').update(readFileSync(zipPath)).digest('hex');
      const result = extractSafeZip(zipPath, source, {
        maxEntries: ctx.env.MAX_ARCHIVE_ENTRIES, maxExtractedBytes: ctx.env.MAX_EXTRACTED_BYTES,
        maxPathDepth: ctx.env.MAX_ARCHIVE_PATH_DEPTH, maxCompressionRatio: ctx.env.MAX_ARCHIVE_COMPRESSION_RATIO,
      });
      if (!result.files.some((file) => file === 'package.json' || file.endsWith('/package.json'))) throw new ArchiveError('archive must contain a package.json project marker');
      const sourceSubpath = relative(workspace, result.sourceRoot) || 'source';
      const request: Record<string, unknown> = { ...(JSON.parse(run.request_json) as Record<string, unknown>), sourceSubpath };
      const prompt = { version: 'v1', sha256: createHash('sha256').update('ultimate-deployer-conversion-prompt:v1').digest('hex'), runId: run.id, sourceSubpath, workerSlug: request.workerSlug };
      writeFileSync(join(workspace, 'PROMPT.json'), JSON.stringify(prompt, null, 2), { mode: 0o600, flag: 'wx' });
      ctx.db.prepare('UPDATE runs SET log_path = ?, workspace_path = ?, request_json = ? WHERE id = ?').run(ctx.logs.pathFor(run.id), workspace, JSON.stringify(request), run.id);
      addArtifact(ctx.db, { runId: run.id, kind: 'upload_zip', path: zipPath, sha256: digest, byteSize: statSync(zipPath).size });
      ctx.logs.appendLine(run.id, `# accepted ZIP upload (${result.files.length} files); source root: ${result.sourceRoot === source ? '.' : 'single top-level directory'}`);
      audit(ctx.db, 'user', req.user!.id, 'conversion.create', 'run', run.id, { projectId: project.id, aiProfileId });
      ctx.queue.notify();
      return reply.code(202).send({ projectId: project.id, runId: run.id, status: 'queued' });
    } catch (err) {
      rmSync(stagedZip, { force: true });
      const message = err instanceof Error ? err.message : String(err);
      if (created) {
        finalizeRun(ctx.db, created.run.id, ['queued'], 'failed', { errorSummary: `conversion preflight failed: ${message}` });
        ctx.logs.appendLine(created.run.id, `! conversion preflight failed: ${message}`);
        ctx.logs.finish(created.run.id);
      }
      if (err instanceof ArchiveError) return reply.code(400).send({ code: 'invalid_archive', message, ...(created ? { projectId: created.projectId, runId: created.run.id } : {}) });
      throw err;
    } finally {
      rmSync(stagedZip, { force: true });
    }
  });
}

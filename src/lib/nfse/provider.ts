import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import {
  ContribuinteService,
  TipoAmbiente,
  buildDpsXml,
  validateDps,
  type DpsData,
} from "nfse-nacional";
import { getEnv } from "@/lib/config/env";
import { getDb } from "@/lib/db/client";
import { adnState, notas, templates } from "@/lib/db/schema";
import { fetchDfeFromNsu } from "./adn-client";
import {
  assertCircuitClosed,
  getCircuitStatus,
  recordGovFailure,
  recordGovSuccess,
} from "./circuit-breaker";
import { getCertificateInfo, getCertificateStatus } from "./certificate";
import { allocateDpsNumber, peekNextDpsNumber } from "./dps-counter";
import {
  beginIdempotency,
  completeIdempotency,
  failIdempotency,
} from "./idempotency";
import { log } from "@/lib/log";
import { describeError } from "./safe-log";
import {
  buildDpsFromTemplate,
  deepMerge,
  extractNotaMeta,
  type EmitParams,
} from "./template-merge";
import {
  fixedPayloadFromNotaSources,
  parseDpsXmlToDpsData,
  toFixedPayload,
} from "./dps-from-xml";
import { ensureNotaArtifacts } from "./pdf";
import {
  DEFAULT_PARAM_FIELDS,
  normalizeParamSchema,
} from "@/lib/templates/types";

function service() {
  const env = getEnv();
  getCertificateInfo();
  return new ContribuinteService({
    ambiente: env.isProducao ? TipoAmbiente.Producao : TipoAmbiente.Homologacao,
    certificatePath: env.CERT_PATH,
    certificatePassword: env.CERT_PASSWORD,
    codigoMunicipio: env.CODIGO_MUNICIPIO,
  });
}

function summarizeGovResult(result: unknown): Record<string, unknown> {
  if (typeof result === "boolean") return { exists: result };
  if (!result || typeof result !== "object") return {};
  const row = result as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of [
    "chaveAcesso",
    "chNFSe",
    "cStat",
    "xMotivo",
    "empty",
    "ultimoNsu",
    "maxNsu",
  ] as const) {
    const value = row[key];
    if (value !== undefined && typeof value !== "object") out[key] = value;
  }
  if (Array.isArray(row.items)) out.count = row.items.length;
  return out;
}

async function withGov<T>(
  op: string,
  fn: () => Promise<T>,
  fields?: Record<string, unknown>,
): Promise<T> {
  assertCircuitClosed();
  const started = Date.now();
  log.info("gov.start", { op, ...fields });
  try {
    const result = await fn();
    recordGovSuccess();
    log.info("gov.ok", {
      op,
      ms: Date.now() - started,
      ...fields,
      ...summarizeGovResult(result),
    });
    return result;
  } catch (error) {
    const report = describeError(error);
    recordGovFailure(error);
    log.error("gov.error", {
      op,
      ms: Date.now() - started,
      ...fields,
      status: report.status,
      code: report.code,
      sefinStatus: report.sefinStatus,
      message: report.message,
      details: report.details,
      bodyLength: report.bodyLength,
    });
    throw error;
  }
}

function attachLogContext(error: unknown, context: Record<string, unknown>) {
  if (error && typeof error === "object") {
    (error as { logContext?: Record<string, unknown> }).logContext = context;
  }
}

function serializeNota(row: typeof notas.$inferSelect) {
  return {
    id: row.id,
    chaveAcesso: row.chaveAcesso,
    dpsId: row.dpsId,
    numeroDps: row.numeroDps,
    serie: row.serie,
    status: row.status,
    ambiente: row.ambiente,
    tomadorNome: row.tomadorNome,
    tomadorDoc: row.tomadorDoc,
    valor: row.valor,
    competencia: row.competencia,
    discriminacao: row.discriminacao,
    templateId: row.templateId,
    source: row.source,
    nsu: row.nsu,
    createdAt: row.createdAt,
    hasXml: Boolean(row.xmlNfse || row.xmlPath),
    hasPdf: Boolean(row.pdfPath),
    xmlPath: row.xmlPath,
    pdfPath: row.pdfPath,
    pdfSource: row.pdfSource,
  };
}

export async function listNotas(filters?: {
  q?: string;
  status?: string;
  limit?: number;
}) {
  const db = getDb();
  const rows = db.select().from(notas).orderBy(desc(notas.createdAt)).all();
  let filtered = rows;
  if (filters?.status) {
    filtered = filtered.filter((r) => r.status === filters.status);
  }
  if (filters?.q) {
    const q = filters.q.toLowerCase();
    filtered = filtered.filter(
      (r) =>
        r.chaveAcesso?.toLowerCase().includes(q) ||
        r.tomadorNome?.toLowerCase().includes(q) ||
        r.tomadorDoc?.includes(q) ||
        r.discriminacao?.toLowerCase().includes(q),
    );
  }
  const limit = filters?.limit ?? 100;
  return filtered.slice(0, limit).map(serializeNota);
}

export async function getNotaByChave(chave: string, fetchRemote = false) {
  const db = getDb();
  const local = db
    .select()
    .from(notas)
    .where(eq(notas.chaveAcesso, chave))
    .get();

  if (local?.xmlNfse || !fetchRemote) {
    return local
      ? {
          ...serializeNota(local),
          xmlNfse: local.xmlNfse,
          payloadEnviado: local.payloadEnviado
            ? JSON.parse(local.payloadEnviado)
            : null,
        }
      : null;
  }

  const consulta = await withGov("consultar", () => service().consultar(chave), {
    chave,
  });
  const xml =
    typeof consulta === "object" && consulta && "xml" in consulta
      ? String((consulta as { xml?: string }).xml ?? "")
      : JSON.stringify(consulta);

  if (local) {
    db.update(notas)
      .set({ xmlNfse: xml || local.xmlNfse })
      .where(eq(notas.id, local.id))
      .run();
    const updated = db.select().from(notas).where(eq(notas.id, local.id)).get()!;
    return {
      ...serializeNota(updated),
      xmlNfse: updated.xmlNfse,
      payloadEnviado: updated.payloadEnviado
        ? JSON.parse(updated.payloadEnviado)
        : null,
    };
  }

  const id = randomUUID();
  db.insert(notas)
    .values({
      id,
      chaveAcesso: chave,
      status: "autorizada",
      ambiente: getEnv().NFSE_AMBIENTE,
      xmlNfse: xml,
      source: "sefin",
    })
    .run();

  const created = db.select().from(notas).where(eq(notas.id, id)).get()!;
  return {
    ...serializeNota(created),
    xmlNfse: created.xmlNfse,
    payloadEnviado: null,
  };
}

export function duplicateNotaDraft(chave: string) {
  const db = getDb();
  const local = db
    .select()
    .from(notas)
    .where(eq(notas.chaveAcesso, chave))
    .get();
  if (!local) return null;

  const payload = local.payloadEnviado
    ? (JSON.parse(local.payloadEnviado) as Record<string, unknown>)
    : null;

  let suggestedFixedPayload: Record<string, unknown> | null = null;
  try {
    suggestedFixedPayload = fixedPayloadFromNotaSources({
      payloadEnviado: payload,
      xmlNfse: local.xmlNfse,
    });
  } catch {
    suggestedFixedPayload = null;
  }

  return {
    fromChave: chave,
    suggestedParams: {
      tomadorNome: local.tomadorNome,
      tomadorDoc: local.tomadorDoc,
      valor: local.valor,
      competencia: local.competencia,
      discriminacao: local.discriminacao,
    },
    templateId: local.templateId,
    payloadEnviado: payload,
    suggestedFixedPayload,
  };
}

/** Nomes dos filhos diretos de infDPS, sem valores. Serve para ver a ordem que a SEFIN recebeu. */
function infDpsElementOrder(xml: string): string[] {
  const start = xml.indexOf("<infDPS");
  const openEnd = start >= 0 ? xml.indexOf(">", start) : -1;
  const close = xml.lastIndexOf("</infDPS>");
  if (openEnd < 0 || close < 0) return [];
  const inner = xml.slice(openEnd + 1, close);
  const names: string[] = [];
  let depth = 0;
  const re = /<\/?([A-Za-z0-9]+)[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(inner))) {
    const token = match[0];
    if (token.startsWith("</")) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0) names.push(match[1]);
    if (!token.endsWith("/>")) depth += 1;
  }
  return names;
}

function dpsContext(dps: DpsData, extra?: Record<string, unknown>) {
  const meta = extractNotaMeta(dps);
  return {
    dpsId: meta.dpsId,
    numeroDps: meta.numeroDps,
    serie: meta.serie,
    versao: dps.versao,
    valor: meta.valor,
    competencia: meta.competencia,
    tomadorDoc: meta.tomadorDoc,
    ...extra,
  };
}

async function emitPreparedDps(options: {
  dps: DpsData;
  idempotencyKey: string;
  templateId?: string | null;
}) {
  const ctx = dpsContext(options.dps, {
    templateId: options.templateId ?? null,
    idempotencyKey: options.idempotencyKey,
  });
  const started = beginIdempotency(options.idempotencyKey);
  if (started.kind === "hit") {
    log.info("nfse.emit.idempotent", ctx);
    return { ...started.response, idempotent: true };
  }
  if (started.kind === "inflight") {
    const err = new Error("Emissão com esta Idempotency-Key ainda em andamento");
    (err as Error & { status: number }).status = 409;
    (err as Error & { code: string }).code = "IDEMPOTENCY_INFLIGHT";
    attachLogContext(err, ctx);
    throw err;
  }

  try {
    const validation = validateDps(options.dps);
    if (!validation.isValid) {
      const err = new Error(
        `DPS inválida: ${validation.errors.join("; ")}`,
      );
      (err as Error & { status: number }).status = 400;
      (err as Error & { code: string }).code = "DPS_INVALID";
      (err as Error & { details: string[] }).details = validation.errors;
      throw err;
    }

    const exists = await withGov(
      "verificarDps",
      () => service().verificarDps(options.dps.infDps.id),
      ctx,
    );
    if (exists) {
      const existing = await withGov(
        "consultarDps",
        () => service().consultarDps(options.dps.infDps.id),
        ctx,
      );
      const chave =
        typeof existing === "object" && existing && "chaveAcesso" in existing
          ? String((existing as { chaveAcesso?: string }).chaveAcesso ?? "")
          : "";

      const db = getDb();
      let nota = chave
        ? db.select().from(notas).where(eq(notas.chaveAcesso, chave)).get()
        : null;

      if (!nota) {
        const id = randomUUID();
        const meta = extractNotaMeta(options.dps);
        db.insert(notas)
          .values({
            id,
            chaveAcesso: chave || null,
            dpsId: meta.dpsId,
            numeroDps: meta.numeroDps,
            serie: meta.serie,
            status: "autorizada",
            ambiente: getEnv().NFSE_AMBIENTE,
            payloadEnviado: JSON.stringify(options.dps),
            tomadorNome: meta.tomadorNome,
            tomadorDoc: meta.tomadorDoc,
            valor: meta.valor,
            competencia: meta.competencia,
            discriminacao: meta.discriminacao,
            templateId: options.templateId ?? null,
            source: "local",
          })
          .run();
        nota = db.select().from(notas).where(eq(notas.id, id)).get()!;
      }

      const response = { nota: serializeNota(nota), reusedExistingDps: true };
      completeIdempotency(options.idempotencyKey, nota.id, response);
      log.info("nfse.emit.reused", { ...ctx, chave, notaId: nota.id });
      return response;
    }

    const ordem = infDpsElementOrder(buildDpsXml(options.dps));
    log.info("nfse.xml.ordem", { ...ctx, ordem: ordem.join(",") });

    const emissao = await withGov(
      "emitir",
      () => service().emitir(options.dps),
      ctx,
    );
    const chave =
      (emissao as { chaveAcesso?: string; chNFSe?: string }).chaveAcesso ??
      (emissao as { chNFSe?: string }).chNFSe ??
      null;
    const xml =
      (emissao as { xml?: string; xmlNfse?: string }).xml ??
      (emissao as { xmlNfse?: string }).xmlNfse ??
      null;

    const id = randomUUID();
    const meta = extractNotaMeta(options.dps);
    const db = getDb();
    db.insert(notas)
      .values({
        id,
        chaveAcesso: chave,
        dpsId: meta.dpsId,
        numeroDps: meta.numeroDps,
        serie: meta.serie,
        status: "autorizada",
        ambiente: getEnv().NFSE_AMBIENTE,
        payloadEnviado: JSON.stringify(options.dps),
        xmlNfse: xml,
        tomadorNome: meta.tomadorNome,
        tomadorDoc: meta.tomadorDoc,
        valor: meta.valor,
        competencia: meta.competencia,
        discriminacao: meta.discriminacao,
        templateId: options.templateId ?? null,
        source: "local",
      })
      .run();

    let nota = db.select().from(notas).where(eq(notas.id, id)).get()!;
    if (chave && xml) {
      try {
        await ensureNotaArtifacts({
          chave,
          xml,
          generatePdf: true,
        });
        nota = db.select().from(notas).where(eq(notas.id, id)).get()!;
      } catch (error) {
        log.warn("nfse.pdf.fail", {
          ...ctx,
          chave,
          notaId: id,
          message: describeError(error).message,
        });
      }
    }

    const response = {
      nota: serializeNota(nota),
      emissao: {
        chaveAcesso: chave,
      },
      files: {
        xmlPath: nota.xmlPath,
        pdfPath: nota.pdfPath,
        pdfSource: nota.pdfSource,
      },
    };
    completeIdempotency(options.idempotencyKey, nota.id, response);
    log.info("nfse.emit.autorizada", {
      ...ctx,
      chave,
      notaId: nota.id,
      hasXml: Boolean(nota.xmlNfse || nota.xmlPath),
      hasPdf: Boolean(nota.pdfPath),
    });
    return response;
  } catch (error) {
    failIdempotency(options.idempotencyKey);
    attachLogContext(error, ctx);
    throw error;
  }
}

function assertFixedPayloadUsable(fixed: Record<string, unknown>) {
  const inf =
    (fixed.infDps as Record<string, unknown> | undefined) ?? fixed;
  const servico = inf.servico as Record<string, unknown> | undefined;
  const prestador = inf.prestador as Record<string, unknown> | undefined;
  const regime = prestador?.regimeTributario as
    | Record<string, unknown>
    | undefined;
  if (!servico || typeof servico !== "object") {
    const err = new Error(
      "Informe um template ou fixedPayload com infDps.servico",
    );
    (err as Error & { status: number }).status = 400;
    throw err;
  }
  if (!regime || typeof regime !== "object") {
    const err = new Error(
      "Informe prestador.regimeTributario no template ou fixedPayload",
    );
    (err as Error & { status: number }).status = 400;
    throw err;
  }
}

export async function emitNota(input: {
  idempotencyKey: string;
  templateId?: string;
  params?: EmitParams;
  fixedPayload?: Record<string, unknown>;
  dryRun?: boolean;
}) {
  const db = getDb();
  let fixed: Record<string, unknown> = {};
  let templateId = input.templateId ?? null;

  if (input.templateId) {
    const tpl = db
      .select()
      .from(templates)
      .where(eq(templates.id, input.templateId))
      .get();
    if (!tpl) {
      const err = new Error("Template não encontrado");
      (err as Error & { status: number }).status = 404;
      throw err;
    }
    fixed = JSON.parse(tpl.fixedPayload) as Record<string, unknown>;
    templateId = tpl.id;
  }

  if (input.fixedPayload && typeof input.fixedPayload === "object") {
    fixed = input.templateId
      ? deepMerge(fixed, input.fixedPayload)
      : input.fixedPayload;
  }

  if (!input.templateId && !input.fixedPayload) {
    const err = new Error(
      "Informe templateId ou fixedPayload para emitir",
    );
    (err as Error & { status: number }).status = 400;
    throw err;
  }

  assertFixedPayloadUsable(fixed);

  if (input.dryRun) {
    const peeked = peekNextDpsNumber();
    const dps = buildDpsFromTemplate({
      fixedPayload: fixed,
      params: input.params,
      serie: peeked.serie,
      numeroDps: peeked.numero,
    });
    const validation = validateDps(dps);
    const dryFields = {
      templateId,
      dpsId: dps.infDps.id,
      numeroDps: dps.infDps.numeroDps,
      serie: dps.infDps.serie,
      versao: dps.versao,
      valid: validation.isValid,
      errorCount: validation.errors.length,
      errors: validation.errors,
    };
    if (validation.isValid) log.info("nfse.dry_run", dryFields);
    else log.warn("nfse.dry_run", dryFields);
    return {
      dryRun: true,
      valid: validation.isValid,
      errors: validation.errors,
      dps,
    };
  }

  const { serie, numero } = allocateDpsNumber();
  log.info("nfse.dps.allocated", { serie, numero, templateId });
  const dps = buildDpsFromTemplate({
    fixedPayload: fixed,
    params: input.params,
    serie,
    numeroDps: numero,
  });

  return emitPreparedDps({
    dps,
    idempotencyKey: input.idempotencyKey,
    templateId,
  });
}

function ensureAdnState() {
  const db = getDb();
  let row = db.select().from(adnState).where(eq(adnState.id, 1)).get();
  if (!row) {
    db.insert(adnState).values({ id: 1, ultimoNsu: "0" }).run();
    row = db.select().from(adnState).where(eq(adnState.id, 1)).get()!;
  }
  return row;
}

export function getAdnStatus() {
  const row = ensureAdnState();
  return {
    ultimoNsu: row.ultimoNsu,
    lastSyncAt: row.lastSyncAt,
    nextAllowedAt: row.nextAllowedAt,
    lastError: row.lastError,
    syncing: Boolean(row.syncing),
    canSyncNow:
      !row.syncing &&
      (!row.nextAllowedAt || new Date(row.nextAllowedAt).getTime() <= Date.now()),
  };
}

export async function syncAdn() {
  const env = getEnv();
  const db = getDb();
  const state = ensureAdnState();

  if (state.syncing) {
    const err = new Error("Sync ADN já em andamento");
    (err as Error & { status: number }).status = 409;
    throw err;
  }

  if (state.nextAllowedAt && new Date(state.nextAllowedAt).getTime() > Date.now()) {
    const err = new Error(
      `Sync ADN em cooldown até ${state.nextAllowedAt} (mín. 1h sem documentos novos)`,
    );
    (err as Error & { status: number }).status = 429;
    throw err;
  }

  db.update(adnState)
    .set({ syncing: 1, lastError: null })
    .where(eq(adnState.id, 1))
    .run();

  let synced = 0;
  let currentNsu = state.ultimoNsu || "0";
  let nextAllowedAt: string | null = null;

  try {
    // Drain while documents keep arriving. Stop and cool down when empty.
    for (let batch = 0; batch < 100; batch++) {
      const page = await withGov(
        "adn.dfe",
        () => fetchDfeFromNsu(currentNsu),
        { nsu: currentNsu },
      );

      if (page.empty || page.items.length === 0) {
        nextAllowedAt = new Date(
          Date.now() + env.ADN_SYNC_MIN_INTERVAL_MS,
        ).toISOString();
        break;
      }

      for (const item of page.items) {
        if (item.chaveAcesso) {
          const existing = db
            .select()
            .from(notas)
            .where(eq(notas.chaveAcesso, item.chaveAcesso))
            .get();
          if (existing) {
            if (item.xml && !existing.xmlNfse) {
              db.update(notas)
                .set({ xmlNfse: item.xml, nsu: item.nsu, source: existing.source })
                .where(eq(notas.id, existing.id))
                .run();
            }
            if (item.xml) {
              await ensureNotaArtifacts({
                chave: item.chaveAcesso,
                xml: item.xml,
                generatePdf: false,
              });
            }
          } else {
            db.insert(notas)
              .values({
                id: randomUUID(),
                chaveAcesso: item.chaveAcesso,
                status: "autorizada",
                ambiente: env.NFSE_AMBIENTE,
                xmlNfse: item.xml ?? null,
                source: "adn",
                nsu: item.nsu,
              })
              .run();
            if (item.xml) {
              await ensureNotaArtifacts({
                chave: item.chaveAcesso,
                xml: item.xml,
                generatePdf: false,
              });
            }
            synced += 1;
          }
        }
        currentNsu = item.nsu;
      }

      if (page.maxNsu && page.maxNsu !== currentNsu) {
        currentNsu = page.maxNsu;
      }

      if (page.items.length < 50) {
        // Likely caught up; enforce cooldown before next poll.
        nextAllowedAt = new Date(
          Date.now() + env.ADN_SYNC_MIN_INTERVAL_MS,
        ).toISOString();
        break;
      }
    }

    db.update(adnState)
      .set({
        ultimoNsu: currentNsu,
        lastSyncAt: new Date().toISOString(),
        nextAllowedAt,
        syncing: 0,
        lastError: null,
      })
      .where(eq(adnState.id, 1))
      .run();

    log.info("adn.sync.ok", { synced, ultimoNsu: currentNsu, nextAllowedAt });
    return {
      synced,
      ultimoNsu: currentNsu,
      nextAllowedAt,
    };
  } catch (error) {
    const report = describeError(error);
    log.error("adn.sync.fail", {
      message: report.message,
      code: report.code,
      status: report.status,
      details: report.details,
      ultimoNsu: currentNsu,
      synced,
    });
    db.update(adnState)
      .set({
        syncing: 0,
        lastError: report.message,
      })
      .where(eq(adnState.id, 1))
      .run();
    throw error;
  }
}

export function listTemplates() {
  return getDb()
    .select()
    .from(templates)
    .orderBy(desc(templates.createdAt))
    .all()
    .map((t) => ({
      id: t.id,
      name: t.name,
      description: t.description,
      paramSchema: JSON.parse(t.paramSchema || "{}"),
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    }));
}

export function getTemplate(id: string) {
  const t = getDb().select().from(templates).where(eq(templates.id, id)).get();
  if (!t) return null;
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    fixedPayload: JSON.parse(t.fixedPayload),
    paramSchema: JSON.parse(t.paramSchema || "{}"),
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

export function createTemplate(input: {
  name: string;
  description?: string;
  fixedPayload: Record<string, unknown>;
  paramSchema?: Record<string, unknown>;
}) {
  const id = randomUUID();
  const paramSchema =
    input.paramSchema && Object.keys(input.paramSchema).length > 0
      ? input.paramSchema
      : { fields: DEFAULT_PARAM_FIELDS.map((f) => ({ ...f })) };
  getDb()
    .insert(templates)
    .values({
      id,
      name: input.name,
      description: input.description ?? "",
      fixedPayload: JSON.stringify(input.fixedPayload),
      paramSchema: JSON.stringify(normalizeParamSchema(paramSchema)),
    })
    .run();
  return getTemplate(id);
}

export function createTemplateFromNota(
  chave: string,
  input?: { name?: string; description?: string },
) {
  const db = getDb();
  const local = db
    .select()
    .from(notas)
    .where(eq(notas.chaveAcesso, chave))
    .get();
  if (!local) {
    const err = new Error("Nota não encontrada");
    (err as Error & { status: number }).status = 404;
    throw err;
  }

  const payload = local.payloadEnviado
    ? (JSON.parse(local.payloadEnviado) as Record<string, unknown>)
    : null;
  const fixedPayload = fixedPayloadFromNotaSources({
    payloadEnviado: payload,
    xmlNfse: local.xmlNfse,
  });

  const defaultName =
    input?.name?.trim() ||
    (local.tomadorNome
      ? `Template — ${local.tomadorNome}`
      : `Template — ${chave.slice(0, 12)}`);

  const disc =
    local.discriminacao ||
    (
      (
        (fixedPayload.infDps as Record<string, unknown> | undefined)
          ?.servico as Record<string, unknown> | undefined
      )?.xDescServ as string | undefined
    );

  const paramFields = DEFAULT_PARAM_FIELDS.map((f) => {
    if (f.key === "discriminacao" && disc) {
      return { ...f, defaultValue: disc };
    }
    if (f.key === "valor" && local.valor != null) {
      return { ...f, defaultValue: local.valor };
    }
    return { ...f };
  });

  return createTemplate({
    name: defaultName,
    description:
      input?.description?.trim() ||
      `Criado a partir da nota ${chave}`,
    fixedPayload,
    paramSchema: { fields: paramFields },
  });
}

/** Cria template a partir de XML de NFS-e (seed / import). */
export function createTemplateFromXml(
  xml: string,
  input: { name: string; description?: string },
) {
  const fixedPayload = toFixedPayload(parseDpsXmlToDpsData(xml));

  const inf = fixedPayload.infDps as Record<string, unknown> | undefined;
  const servico = inf?.servico as Record<string, unknown> | undefined;
  const disc = servico?.xDescServ as string | undefined;

  const paramFields = DEFAULT_PARAM_FIELDS.map((f) => {
    if (f.key === "discriminacao" && disc) {
      return { ...f, defaultValue: disc };
    }
    return { ...f };
  });

  return createTemplate({
    name: input.name,
    description: input.description,
    fixedPayload,
    paramSchema: { fields: paramFields },
  });
}

export function updateTemplate(
  id: string,
  input: {
    name?: string;
    description?: string;
    fixedPayload?: Record<string, unknown>;
    paramSchema?: Record<string, unknown>;
  },
) {
  const existing = getTemplate(id);
  if (!existing) return null;
  getDb()
    .update(templates)
    .set({
      name: input.name ?? existing.name,
      description: input.description ?? existing.description,
      fixedPayload: JSON.stringify(input.fixedPayload ?? existing.fixedPayload),
      paramSchema: JSON.stringify(input.paramSchema ?? existing.paramSchema),
      updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    })
    .where(eq(templates.id, id))
    .run();
  return getTemplate(id);
}

export function deleteTemplate(id: string) {
  const existing = getTemplate(id);
  if (!existing) return false;
  getDb().delete(templates).where(eq(templates.id, id)).run();
  return true;
}

export function getSystemStatus() {
  const env = getEnv();
  return {
    ambiente: env.NFSE_AMBIENTE,
    codigoMunicipio: env.CODIGO_MUNICIPIO,
    authEnabled: env.authRequired,
    certificate: getCertificateStatus(),
    circuit: getCircuitStatus(),
    adn: getAdnStatus(),
    dpsSerie: env.DPS_SERIE,
  };
}

import { z } from 'zod';

const actionMode = z.enum(['once', 'hold']);
const priority = z.enum(['explicit', 'ambient']);
const status = z.enum(['idle', 'pending', 'applied']);
const facing = z.enum(['left', 'right']);
const milliseconds = z.number().int().nonnegative();
const actionId = z.string().min(1).max(256);
const requestId = z.string().min(1).max(128);
const stageId = z.number().int().min(-2147483648).max(2147483647);
const instanceId = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
export const leaseMs = z.number().int().min(1000).max(30000);

export function isControlHost(host: string): boolean {
  const octets = host.split('.');
  return host !== '0.0.0.0' && octets.length === 4 && octets.every(octet =>
    /^(?:0|[1-9][0-9]{0,2})$/.test(octet) && Number(octet) <= 255);
}

export const identitySchema = z.object({
  protocolVersion: z.literal(2), instanceId, pid: z.number().int().positive(),
  processStartMs: milliseconds.nullable(), label: z.string(),
  model: z.string().min(1).regex(/^[^\\/:]+$/), title: z.string(), appVersion: z.string(),
});
export const discoverySchema = identitySchema.extend({
  host: z.string().refine(isControlHost).default('127.0.0.1'),
  port: z.number().int().min(1).max(65535), token: z.string().regex(/^[!-~]{1,512}$/),
});
export const petSchema = identitySchema.pick({ label: true, model: true, title: true }).extend({ petId: instanceId });
export const stateSchema = identitySchema.pick({ instanceId: true, label: true, model: true }).extend({
  stage: stageId, stageName: z.string(), facing, manual: z.boolean(),
  currentAction: z.string().nullable(), targetAction: z.string().nullable(),
  mode: z.enum(['auto', 'external', 'manual']), priority: priority.nullable(),
  leaseRemainingMs: milliseconds, requestId: requestId.nullable(), status,
});
export const actionsSchema = z.object({ actions: z.array(z.object({
  id: z.string(), type: z.string(), modes: z.array(actionMode),
})) });
export const stagesSchema = z.object({
  stages: z.array(z.object({ id: stageId, name: z.string(), current: z.boolean() })),
  currentStage: stageId, currentStageName: z.string(),
});
export const stageResultSchema = stagesSchema.extend(actionsSchema.shape);
export const facingSchema = z.object({ facing });
export const commandSchema = z.object({ action: actionId, mode: actionMode, leaseMs, requestId: requestId.optional() });
export const acceptedSchema = z.object({
  leaseId: z.string().min(1), requestId, status: z.enum(['pending', 'applied', 'superseded']),
});
export const renewSchema = z.object({ leaseId: z.string().min(1), leaseRemainingMs: milliseconds });
export const releaseSchema = z.object({ released: z.literal(true) });
export const selector = { petId: instanceId.optional() };
export const stageSelector = z.union([stageId, z.string().min(1).max(256)]);
export type Identity = z.infer<typeof identitySchema>;
export type Pet = z.infer<typeof petSchema>;
export type Command = z.infer<typeof commandSchema>;

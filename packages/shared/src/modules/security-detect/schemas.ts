import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {dateTimeCheck} from '../../validation';
import {idSchema,pageSchema} from '../../common';

export const detectionKindSchema = z.enum(['massExport','massDelete','suspiciousLogin','permissionChange','dlp','controlsWeakened']);
export const detectionSeveritySchema = z.enum(['low','medium','high','critical']);
export const detectionStatusSchema = z.enum(['open','investigating','resolved','dismissed']);
export const detectionClassificationSchema = z.enum(['privateKey','accessToken','embeddedCredential','emailAddress','paymentCard','nationalId']);
export const detectionFactorSchema = z.enum([
  'failedAttempts','manySources','newDevice','newNetwork','afterFailures','auditCoverage','auditStream','detectionDisabled',
  'dlpDisabled','thresholdRaised','windowShortened','newCountry','newAsn','impossibleTravel',
]);
export const detectionUnscannedSchema = z.enum([
  'tooLarge','timeout','unsupportedType','parseError','extractorUnavailable','ocrUnavailable','ocrQuota','embeddedDocument',
  'limitsExceeded','scanError','encrypted','imagesUnchecked','deleted',
]);
// Reasons that can pass on a second attempt; an administrator may restart such a scan.
export const retryableScanReasons:readonly z.infer<typeof detectionUnscannedSchema>[] = ['extractorUnavailable','scanError','timeout'];
const scanPagesSchema = z.object({checked:taskcupNumber().int().nonnegative(),total:taskcupNumber().int().positive()}).strict();
export const detectionContentAccessSchema = z.enum(['visible','restricted','removed']);
export const detectionEvidenceSchema = z.object({
  count:taskcupNumber().int().positive(),
  classifications:z.array(detectionClassificationSchema),
  factors:z.array(detectionFactorSchema).optional(),
  unscanned:detectionUnscannedSchema.optional(),
  pages:scanPagesSchema.optional(),
  ruleIds:z.array(idSchema).max(50).optional(),
}).strict();

const version = taskcupNumber().int().positive().max(2_147_483_647);
export const detectionSettingsSchema = z.object({
  version,
  enabled:z.boolean(),
  dlpEnabled:z.boolean(),
  alertOnPartialScan:z.boolean(),
  windowMinutes:taskcupNumber().int().min(1).max(1440),
  loginThreshold:taskcupNumber().int().min(2).max(1000),
  deleteThreshold:taskcupNumber().int().min(1).max(1000),
  exportThreshold:taskcupNumber().int().min(1).max(1000000),
  permissionThreshold:taskcupNumber().int().min(1).max(1000),
  mailHourlyLimit:taskcupNumber().int().min(1).max(1000),
  ocrEnabled:z.boolean(),
  ocrDailyLimit:taskcupNumber().int().min(1).max(100000),
  recipientIds:z.array(taskcupPipeline(idSchema.transform(id=>id.toLowerCase()))).max(50).refine(ids=>new Set(ids).size===ids.length),
}).strict();
export const detectionSettingsInputSchema = detectionSettingsSchema.partial({alertOnPartialScan:true});
export const detectionQuerySchema = pageSchema.extend({
  kind:detectionKindSchema.optional(),status:detectionStatusSchema.optional(),severity:detectionSeveritySchema.optional(),
  actorId:idSchema.optional(),
});
export const detectionAlertSchema = z.object({
  id:idSchema,
  version,
  createdAt:z.string().check(dateTimeCheck),
  updatedAt:z.string().check(dateTimeCheck),
  kind:detectionKindSchema,
  severity:detectionSeveritySchema,
  status:detectionStatusSchema,
  actorId:idSchema.nullable(),
  targetId:idSchema.nullable(),
  projectId:idSchema.nullable(),
  issueId:idSchema.nullable(),
  issueKey:z.string().nullable(),
  commentId:idSchema.nullable(),
  fieldId:idSchema.nullable(),
  contentAccess:detectionContentAccessSchema,
  evidence:detectionEvidenceSchema,
}).strict();
export const detectionUpdateSchema = z.object({version,status:detectionStatusSchema}).strict();
export const detectionHistorySchema = z.object({
  id:idSchema,
  at:z.string().check(dateTimeCheck),
  actorId:idSchema.nullable(),
  status:detectionStatusSchema,
  version,
}).strict();
export const detectionAuditActivitySchema = z.object({
  id:idSchema,at:z.string().check(dateTimeCheck),action:z.string(),outcome:z.enum(['success','failure']),
}).strict();
export const detectionDetailSchema = z.object({
  alert:detectionAlertSchema,
  timeline:z.array(detectionHistorySchema),
  timelineNextCursor:z.string().nullable(),
  activity:z.array(z.object({
    at:z.string().check(dateTimeCheck),
    kind:detectionKindSchema,
    count:taskcupNumber().int().positive(),
  }).strict()),
  auditActivity:z.array(detectionAuditActivitySchema),
  auditNextCursor:z.string().nullable(),
  relatedAlerts:z.array(detectionAlertSchema.pick({id:true,createdAt:true,kind:true,severity:true,status:true})),
  recommendations:z.array(z.enum([
    'reviewSessions','rotateCredentials','reviewMembership','checkExports','restoreContent','removeSensitiveContent','reviewControls',
  ])),
}).strict();

export const detectionCapabilitiesSchema = z.object({geoip:z.boolean(),ocr:z.boolean(),documents:z.boolean()}).strict();

const keyword = z.string().trim().min(2).max(100).regex(/^[^\0]*$/);
const ruleFields = z.object({
  name:z.string().trim().min(1).max(120).regex(/^[^\0]*$/),
  pattern:z.string().min(1).max(256).regex(/^[^\0]*$/).nullable(),
  keywords:z.array(keyword).max(50).refine(values=>new Set(values.map(value=>value.toLowerCase())).size===values.length),
  severity:detectionSeveritySchema,
  action:z.enum(['alert','notify']),
  enabled:z.boolean(),
}).strict();
const ruleHasMatcher = {message:'Add a pattern or at least one keyword',path:['keywords']};
export const detectionRuleInputSchema = ruleFields.refine(rule=>rule.pattern!==null || rule.keywords.length>0,ruleHasMatcher);
export const detectionRuleUpdateSchema = ruleFields.extend({version})
  .refine(rule=>rule.pattern!==null || rule.keywords.length>0,ruleHasMatcher);
export const detectionRuleSchema = z.object({
  id:idSchema,version,name:z.string(),pattern:z.string().nullable(),keywords:z.array(z.string()),severity:detectionSeveritySchema,
  action:z.enum(['alert','notify']),enabled:z.boolean(),createdAt:z.string().check(dateTimeCheck),updatedAt:z.string().check(dateTimeCheck),
}).strict();

export const retroscanStateSchema = z.enum(['queued','running','completed','cancelled','failed']);
export const retroscanPhaseSchema = z.enum(['issues','comments','attachments','done']);
export const retroscanInputSchema = z.object({projectId:idSchema.nullable()}).strict();
export const retroscanCancelSchema = z.object({version,state:z.literal('cancelled')}).strict();
export const retroscanSchema = z.object({
  id:idSchema,version,actorId:idSchema,projectId:idSchema.nullable(),projectName:z.string().nullable(),state:retroscanStateSchema,phase:retroscanPhaseSchema,
  processed:taskcupNumber().int().nonnegative(),findings:taskcupNumber().int().nonnegative(),unscanned:taskcupNumber().int().nonnegative(),
  total:taskcupNumber().int().nonnegative(),
  errorCode:z.string().nullable(),createdAt:z.string().check(dateTimeCheck),updatedAt:z.string().check(dateTimeCheck),
}).strict();
export const attachmentScanMarkSchema = z.object({
  status:z.literal('unscanned'),reason:detectionUnscannedSchema,pages:scanPagesSchema.optional(),
}).strict();
export const attachmentScanRetrySchema = z.object({id:idSchema}).strict();

export type DetectionKind = z.infer<typeof detectionKindSchema>;
export type DetectionSeverity = z.infer<typeof detectionSeveritySchema>;
export type DetectionFactor = z.infer<typeof detectionFactorSchema>;
export type DetectionAlert = z.infer<typeof detectionAlertSchema>;
export type DetectionDetail = z.infer<typeof detectionDetailSchema>;
export type DetectionEvidence = z.infer<typeof detectionEvidenceSchema>;
export type DetectionSettings = z.infer<typeof detectionSettingsSchema>;
export type DetectionSettingsInput = z.infer<typeof detectionSettingsInputSchema>;
export type DetectionRule = z.infer<typeof detectionRuleSchema>;
export type DetectionRuleInput = z.infer<typeof detectionRuleInputSchema>;
export type DetectionUnscanned = z.infer<typeof detectionUnscannedSchema>;
export type Retroscan = z.infer<typeof retroscanSchema>;
export type AttachmentScanMark = z.infer<typeof attachmentScanMarkSchema>;
export type DetectionCapabilities = z.infer<typeof detectionCapabilitiesSchema>;


import { FastifyInstance } from 'fastify';
import { EscrowController } from '../controllers/escrow.controller.js';
import { validate } from '../middleware/validate.js'; import { authenticate, requireRoles } from '../middleware/auth.js';
import { env } from '../config/env.js'; import prisma from '../utils/prisma.js';
import { jobService } from '../services/job.service.js';
import { verifyWebhookSignature } from '../utils/cryptoField.js';
import { z } from 'zod'; import { Network, AssetCode, Role } from '@prisma/client';
import { paginationSchema, cuidParamSchema, providerParamSchema, uuidParamSchema } from '../utils/pagination.js';
import { topUpSchema, claimDepositSchema, withdrawalSchema, batchSchema, depositAddressSchema, payoutAddressSchema, fiatSentSchema, confirmFiatSchema, disputeSchema, disputeProofSchema, resolveDisputeSchema, discussionPostSchema } from '../validators/escrow.js';
import { poolDepositIntentSchema, poolFundSchema, poolWithdrawSchema, poolSettleSchema, privacySettingsSchema } from '../validators/pool.js';

const escrowRate={config:{rateLimit:{max:60,timeWindow:'1 minute',keyGenerator:(r:{ip:string})=>r.ip}}};
// ISSUE 6: tighter per-authenticated-user limit on money-moving / custody endpoints.
// hook:'preHandler' appends the limiter AFTER authenticate in the route's preHandler
// array, so req.user.id is available as the key (no shared-NAT bypass via IP hopping).
// Per-account transaction velocity is additionally enforced transactionally in
// EscrowService.requestWithdrawal (rolled 24h + per-tx caps on WalletAccount).
const moneyRate={config:{rateLimit:{hook:'preHandler' as const,max:env.RATE_LIMIT_MONEY_MAX,timeWindow:env.RATE_LIMIT_MONEY_WINDOW,keyGenerator:(r:any)=>r.user?.id?('user:'+r.user.id):('ip:'+r.ip)}}};
const setupSchema=z.object({network:z.nativeEnum(Network),asset:z.nativeEnum(AssetCode),amount:z.string().regex(/^\d+(\.\d{1,18})?$/),payoutAddress:z.string().max(128).optional()}).strict();
const webhookRate={config:{rateLimit:{max:120,timeWindow:'1 minute',keyGenerator:(r:{ip:string})=>r.ip}}};
// Webhook payload validation (F5): only known topics/fields are enqueued; anything else is stored deduped but never queued.
const webhookPayloadSchema=z.object({topic:z.enum(['deposit.detected','deposit.reorg']).optional(),orderId:z.string().max(64).optional(),userId:z.string().max(64).optional(),intentId:z.string().max(64).optional(),txHash:z.string().max(256).optional(),network:z.nativeEnum(Network).optional(),asset:z.nativeEnum(AssetCode).optional(),receivedAmount:z.string().regex(/^\d+(\.\d{1,18})?$/).max(64).optional(),confirmations:z.coerce.number().int().min(0).max(100000).optional(),toAddress:z.string().max(256).optional()}).passthrough();

export async function escrowRoutes(app:FastifyInstance):Promise<void> {
  const c=new EscrowController();
  app.post('/deposit-address',{preHandler:[authenticate,...([] as never[]),validate(depositAddressSchema)],...escrowRate}, async(req,res)=>{ /*delegate*/ return c.depositAddress(req as never,res as never); });
  app.post('/payout-address',{preHandler:[authenticate,validate(payoutAddressSchema)],...moneyRate}, async(req,res)=>c.payoutAddress(req as never,res as never));
  app.post('/orders/:id/setup',{preHandler:[authenticate,validate(cuidParamSchema, 'params'), validate(setupSchema)],...moneyRate}, async(req,res)=>c.setup(req as never,res as never));
  app.post('/orders/:id/accept-terms',{preHandler:[authenticate,validate(cuidParamSchema, 'params'), validate(z.object({payoutAddress:z.string().max(128).optional()}).strict())],...moneyRate}, async(req,res)=>c.acceptTerms(req as never,res as never));
  // No bank-details routes: the platform never custodies bank/IBAN/fiat
  // details (off-platform exchange; escrow locks crypto until seller confirms).
  app.get('/deposit-intents/:id',{preHandler:[authenticate,validate(cuidParamSchema,'params')]}, async(req,res)=>c.depositIntent(req as never,res as never));
  app.post('/orders/:id/fiat-sent',{preHandler:[authenticate,validate(cuidParamSchema, 'params'), validate(fiatSentSchema)],...moneyRate}, async(req,res)=>c.markFiatSent(req as never,res as never));
  app.post('/orders/:id/confirm-fiat',{preHandler:[authenticate,validate(cuidParamSchema, 'params'), validate(confirmFiatSchema)],...moneyRate}, async(req,res)=>c.confirmFiat(req as never,res as never));
  app.post('/orders/:id/disputes',{preHandler:[authenticate,...( [] as never[]),validate(cuidParamSchema, 'params'), validate(disputeSchema)],...escrowRate}, async(req,res)=>c.dispute(req as never,res as never));
  app.post('/orders/:id/dispute-proof',{preHandler:[authenticate,validate(cuidParamSchema, 'params'), validate(disputeProofSchema)],...escrowRate}, async(req,res)=>c.disputeProof(req as never,res as never));
  app.post('/disputes/:id/resolve',{preHandler:[authenticate,requireRoles(Role.MODERATOR,Role.ADMIN),validate(cuidParamSchema, 'params'), validate(resolveDisputeSchema)],...moneyRate}, async(req,res)=>c.resolveDispute(req as never,res as never));
  app.post('/orders/:id/cancel',{preHandler:[authenticate,validate(cuidParamSchema,'params')]}, async(req,res)=>c.cancel(req as never,res as never));
  app.post('/orders/:id/discussion',{preHandler:[authenticate,validate(cuidParamSchema,'params')]}, async(req,res)=>c.discussionCreate(req as never,res as never));
  app.post('/orders/:id/discussion/messages',{preHandler:[authenticate,validate(cuidParamSchema, 'params'), validate(discussionPostSchema)],...escrowRate}, async(req,res)=>c.discussionPost(req as never,res as never));
  app.get('/orders/:id/discussion/messages',{preHandler:[authenticate,validate(cuidParamSchema,'params'),validate(paginationSchema.extend({since:z.string().max(64).optional()}).strict(),'query')]}, async(req,res)=>c.discussionList(req as never,res as never));
  app.get('/orders/:id/ledger',{preHandler:[authenticate,validate(cuidParamSchema,'params'),validate(paginationSchema,'query')]}, async(req,res)=>c.ledger(req as never,res as never));
  app.get('/admin/escrow',{preHandler:[authenticate,requireRoles(Role.MODERATOR,Role.ADMIN),validate(paginationSchema,'query')]}, async(req,res)=>c.adminOverview(req as never,res as never));

  app.post('/wallet/top-up-intent',{preHandler:[authenticate,validate(topUpSchema)],...moneyRate}, async(req,res)=>c.topUpIntent(req as never,res as never));
  app.get('/wallet/balance',{preHandler:[authenticate,validate(z.object({network:z.nativeEnum(Network),asset:z.nativeEnum(AssetCode)}).strict(),'query')]}, async(req,res)=>c.walletBalance(req as never,res as never));
  app.post('/wallet/claim-deposit',{preHandler:[authenticate,validate(claimDepositSchema)],...moneyRate}, async(req,res)=>c.claimDeposit(req as never,res as never));
  app.post('/orders/:id/fund-from-balance',{preHandler:[authenticate,validate(cuidParamSchema,'params')],...moneyRate}, async(req,res)=>c.fundFromBalance(req as never,res as never));
  app.post('/wallet/withdrawals',{preHandler:[authenticate,validate(withdrawalSchema)],...moneyRate}, async(req,res)=>c.requestWithdrawal(req as never,res as never));
  app.get('/wallet/withdrawals',{preHandler:[authenticate,validate(paginationSchema,'query')]}, async(req,res)=>c.myWithdrawals(req as never,res as never));
  app.post('/admin/settlement-batches',{preHandler:[authenticate,requireRoles(Role.MODERATOR,Role.ADMIN),validate(batchSchema)],...moneyRate}, async(req,res)=>c.createBatch(req as never,res as never));
  app.get('/admin/settlement-batches',{preHandler:[authenticate,requireRoles(Role.MODERATOR,Role.ADMIN),validate(paginationSchema,'query')]}, async(req,res)=>c.listBatches(req as never,res as never));
  app.get('/admin/settlement-batches/:id/withdrawals',{preHandler:[authenticate,requireRoles(Role.MODERATOR,Role.ADMIN),validate(uuidParamSchema,'params'),validate(paginationSchema,'query')]}, async(req,res)=>c.listBatchWithdrawals(req as never,res as never));
  app.get('/wallet/privacy-settings',{preHandler:[authenticate]}, async(req,res)=>c.getPrivacySettings(req as never,res as never));
  app.put('/wallet/privacy-settings',{preHandler:[authenticate,validate(privacySettingsSchema)],...moneyRate}, async(req,res)=>c.setPrivacySettings(req as never,res as never));
  app.post('/wallet/pool/deposit-intent',{preHandler:[authenticate,validate(poolDepositIntentSchema)],...moneyRate}, async(req,res)=>c.poolDepositIntent(req as never,res as never));
  app.post('/wallet/pool/fund-from-balance',{preHandler:[authenticate,validate(poolFundSchema)],...moneyRate}, async(req,res)=>c.poolFundFromBalance(req as never,res as never));
  app.get('/wallet/pool/notes',{preHandler:[authenticate,validate(paginationSchema,'query')]}, async(req,res)=>c.poolNotes(req as never,res as never));
  app.post('/wallet/pool/withdraw',{preHandler:[authenticate,validate(poolWithdrawSchema)],...moneyRate}, async(req,res)=>c.poolWithdraw(req as never,res as never));
  app.get('/wallet/pool/withdrawals/:id',{preHandler:[authenticate,validate(cuidParamSchema,'params')]}, async(req,res)=>c.poolWithdrawal(req as never,res as never));
  app.get('/admin/pool/epochs',{preHandler:[authenticate,requireRoles(Role.MODERATOR,Role.ADMIN),validate(paginationSchema,'query')]}, async(req,res)=>c.poolEpochs(req as never,res as never));
  app.get('/admin/pool/epochs/:id/payouts',{preHandler:[authenticate,requireRoles(Role.MODERATOR,Role.ADMIN),validate(uuidParamSchema,'params'),validate(paginationSchema,'query')]}, async(req,res)=>c.poolEpochPayouts(req as never,res as never));
  app.post('/admin/pool/settle-epoch',{preHandler:[authenticate,requireRoles(Role.MODERATOR,Role.ADMIN),validate(poolSettleSchema)],...moneyRate}, async(req,res)=>c.poolSettleEpoch(req as never,res as never));
  // --- Webhook: NO JWT, signature+timestamp+replay REQUIRED. Raw body needed for HMAC.
  app.post('/webhooks/:provider',{...webhookRate, preHandler:[validate(providerParamSchema,'params')]}, async(req,res)=>{
    const provider=String((req.params as {provider:string}).provider);
    const raw=typeof (req as unknown as {rawBody?:unknown}).rawBody==='string'?(req as unknown as {rawBody:string}).rawBody:(typeof req.body==='string'?req.body:JSON.stringify(req.body??{}));
    const sig=String(req.headers['x-webhook-signature']??''); const ts=Number(req.headers['x-webhook-timestamp']??0);
    const eventId=String(req.headers['x-webhook-event-id']??'');
    if(!env.WEBHOOK_SECRET||!sig||!ts||!eventId) return res.status(401).send({success:false,error:{code:'UNAUTHORIZED',message:'Webhook signature headers required'}});
    if(!verifyWebhookSignature(raw,sig,ts,env.WEBHOOK_SECRET,env.WEBHOOK_TOLERANCE_SEC)) return res.status(401).send({success:false,error:{code:'UNAUTHORIZED',message:'Invalid webhook signature or stale timestamp'}});
    let payload: Record<string,unknown>={}; try{payload=JSON.parse(raw);}catch{return res.status(400).send({success:false,error:{code:'BAD_REQUEST',message:'Invalid JSON'}});}
    const parsedWebhook=webhookPayloadSchema.safeParse(payload); if(!parsedWebhook.success){return res.status(400).send({success:false,error:{code:'VALIDATION_ERROR',message:'Invalid webhook payload'}});} payload=parsedWebhook.data as Record<string,unknown>;
    // persist deduped first -> 202, async job does RPC re-verify + credit (mock: verified payload fields)
    const ev=await prisma.webhookEvent.upsert({where:{provider_eventId:{provider,eventId}},update:{},create:{provider,eventId,network:(payload.network as Network|undefined),topic:String(payload.topic??''),rawPayload:payload as never,signatureVerified:true}});
    if(ev.status==='PROCESSED'){ return res.status(202).send({success:true,data:{duplicate:true}}); }
    if(payload.topic==='deposit.detected'&&payload.orderId){
      await jobService.enqueue('PROCESS_DEPOSIT',{eventId,provider,orderId:payload.orderId,txHash:payload.txHash,network:payload.network,asset:payload.asset,receivedAmount:payload.receivedAmount,confirmations:payload.confirmations,toAddress:payload.toAddress});
    } else if(payload.topic==='deposit.detected'&&payload.userId&&!payload.orderId){ await jobService.enqueue('PROCESS_TOPUP',{eventId,provider,userId:payload.userId,txHash:payload.txHash,network:payload.network,asset:payload.asset,receivedAmount:payload.receivedAmount,confirmations:payload.confirmations,toAddress:payload.toAddress,intentId:payload.intentId}); } else if(payload.topic==='deposit.reorg'&&payload.orderId&&payload.txHash){
      await jobService.enqueue('HANDLE_REORG',{eventId,provider,orderId:payload.orderId,txHash:payload.txHash});
    }
    // PROCESSED set by job worker after successful credit (crash-safe)
    return res.status(202).send({success:true,data:{accepted:true,eventId}});
  });
}

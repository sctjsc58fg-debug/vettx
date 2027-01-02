
import { FastifyInstance } from 'fastify';
import { EscrowController } from '../controllers/escrow.controller.js';
import { validate } from '../middleware/validate.js'; import { authenticate, requireRoles } from '../middleware/auth.js';
import { env } from '../config/env.js'; import prisma from '../utils/prisma.js';
import { jobService } from '../services/job.service.js';
import { verifyWebhookSignature } from '../utils/cryptoField.js';
import { isNativeActivity, parseChainHint, parseQuickNodeHints, PRISMA_NETWORK_BY_ALCHEMY, verifyAlchemySignature, verifyChainHintSignature, verifyQuickNodeSignature } from '../config/alchemy.js';
import { depositWatcher } from '../services/watcher.service.js';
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
const webhookPayloadSchema=z.object({topic:z.enum(['deposit.detected','deposit.reorg']).optional(),orderId:z.string().max(64).optional(),userId:z.string().max(64).optional(),intentId:z.string().max(64).optional(),txHash:z.string().max(256).optional(),network:z.nativeEnum(Network).optional(),asset:z.nativeEnum(AssetCode).optional(),receivedAmount:z.string().regex(/^\d+(\.\d{1,18})?$/).max(64).optional(),confirmations:z.coerce.number().int().min(0).max(100000).optional(),toAddress:z.string().max(256).optional(),outputIndex:z.coerce.number().int().min(0).optional()}).passthrough();

export async function escrowRoutes(app:FastifyInstance):Promise<void> {
  const c=new EscrowController();
  app.post('/deposit-address',{preHandler:[authenticate,...([] as never[]),validate(depositAddressSchema)],...escrowRate}, async(req,res)=>{ /*delegate*/ return c.depositAddress(req as never,res as never); });
  app.post('/payout-address',{preHandler:[authenticate,validate(payoutAddressSchema)],...moneyRate}, async(req,res)=>c.payoutAddress(req as never,res as never));
  app.post('/orders/:id/setup',{preHandler:[authenticate,validate(cuidParamSchema, 'params'), validate(setupSchema)],...moneyRate}, async(req,res)=>c.setup(req as never,res as never));
  app.post('/orders/:id/accept-terms',{preHandler:[authenticate,validate(cuidParamSchema, 'params'), validate(z.object({termsHash:z.string().regex(/^[0-9a-f]{64}$/,'termsHash must be the 64-char hex escrow terms hash'),payoutAddress:z.string().max(128).optional()}).strict())],...moneyRate}, async(req,res)=>c.acceptTerms(req as never,res as never));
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
  // --- Alchemy Notify webhook (event-driven deposit detection; free tier). ---
  // Route must be registered BEFORE /webhooks/:provider. X-Alchemy-Signature is
  // HMAC-SHA256 over the exact raw body using the per-webhook signing key.
  // Valid events only enqueue DEPOSIT_SCAN_TRANSFER hints; EscrowService
  // re-verifies on-chain via ChainService before any credit.
  app.post('/webhooks/alchemy',{...webhookRate}, async(req,res)=>{
    const raw=typeof (req as unknown as {rawBody?:unknown}).rawBody==='string'?(req as unknown as {rawBody:string}).rawBody:(typeof req.body==='string'?req.body:JSON.stringify(req.body??{}));
    const sig=String(req.headers['x-alchemy-signature']??'');
    if(!env.ALCHEMY_WEBHOOK_SIGNING_KEY && !env.ALCHEMY_WEBHOOK_SIGNING_KEYS_JSON) return res.status(401).send({success:false,error:{code:'UNAUTHORIZED',message:'Alchemy webhook signing key not configured'}});
    let payload: any; try{payload=JSON.parse(raw);}catch{return res.status(400).send({success:false,error:{code:'BAD_REQUEST',message:'Invalid JSON'}});}
    if(!payload||typeof payload!=='object') return res.status(400).send({success:false,error:{code:'BAD_REQUEST',message:'Invalid webhook payload'}});
    const webhookId=String(payload.webhookId??'');
    if(!verifyAlchemySignature(raw,sig,webhookId||undefined)) return res.status(401).send({success:false,error:{code:'UNAUTHORIZED',message:'Invalid Alchemy webhook signature'}});
    // Respond 200 (Alchemy retries non-200 on Free/PAYG for up to 10 min).
    if(String(payload.type??'')!=='ADDRESS_ACTIVITY') return res.status(200).send({success:true,data:{ignored:true}});
    const mapped=PRISMA_NETWORK_BY_ALCHEMY[String(payload.event?.network??'')];
    if(!mapped) return res.status(200).send({success:true,data:{ignored:true,reason:'unsupported network'}});
    const activities=Array.isArray(payload.event?.activity)?payload.event.activity:[];
    const isBtc=String(payload.event?.network??'').startsWith('BITCOIN');
    let accepted=0;
    for(const [i,a] of activities.entries()){
      // BTC Address Activity (beta): entries are per tracked address with
      // address/txid/direction/netValue/status/removed; incoming + positive
      // net only (self/outgoing and reorg-removed entries never enqueue).
      if(isBtc){
        if(a?.removed===true||String(a?.status??'').toLowerCase()==='removed') continue;
        if(String(a?.direction??'').toLowerCase()!=='incoming') continue;
        const net=BigInt(String(a?.netValue??'0').split('.')[0]||'0');
        if(net<=0n) continue;
        const eventId=(String(payload.id??webhookId)+':'+i).slice(0,128);
        const ev=await prisma.webhookEvent.upsert({where:{provider_eventId:{provider:'alchemy',eventId}},update:{},create:{provider:'alchemy',eventId,network:mapped.network,topic:'ADDRESS_ACTIVITY_BTC',rawPayload:a as never,signatureVerified:true}});
        if(ev.status==='PROCESSED') continue;
        const txHash=String(a.txid??''); const toAddress=String(a.address??'');
        if(!txHash||!toAddress) continue;
        await depositWatcher.enqueueDetected({txHash,network:mapped.network,asset:mapped.asset,toAddress,receivedAmount:'0',confirmations:Number(a?.confirmations??0)});
        accepted++;
        continue;
      }
      if(!isNativeActivity(a)) continue;
      const eventId=(String(payload.id??webhookId)+':'+i).slice(0,128);
      const ev=await prisma.webhookEvent.upsert({where:{provider_eventId:{provider:'alchemy',eventId}},update:{},create:{provider:'alchemy',eventId,network:mapped.network,topic:'ADDRESS_ACTIVITY',rawPayload:a as never,signatureVerified:true}});
      if(ev.status==='PROCESSED') continue;
      const txHash=String(a.hash??''); const toAddress=String(a.toAddress??'');
      if(!txHash||!toAddress) continue;
      await depositWatcher.enqueueDetected({txHash,network:mapped.network,asset:mapped.asset,toAddress,receivedAmount:'0',confirmations:0});
      accepted++;
    }
    return res.status(200).send({success:true,data:{accepted}});
  });
  // --- QuickNode Webhooks/Streams (TRON/XRP/BTC templates): X-QN-* signed. ---
  // One signed channel for QN Webhooks (template-filtered wallet/contract
  // events) and Streams webhook destinations. Trust model identical to the
  // Alchemy/chain-hint routes: hints only, ChainService re-verifies on-chain.
  app.post('/webhooks/quicknode',{...webhookRate}, async(req,res)=>{
    const raw=typeof (req as unknown as {rawBody?:unknown}).rawBody==='string'?(req as unknown as {rawBody:string}).rawBody:(typeof req.body==='string'?req.body:JSON.stringify(req.body??{}));
    const secret=env.QUICKNODE_WEBHOOK_SECRET;
    if(!secret) return res.status(401).send({success:false,error:{code:'UNAUTHORIZED',message:'QuickNode webhook secret not configured'}});
    const nonce=String(req.headers['x-qn-nonce']??'');
    const ts=String(req.headers['x-qn-timestamp']??'');
    const sig=String(req.headers['x-qn-signature']??'');
    if(!verifyQuickNodeSignature(raw,nonce,ts,sig,secret)) return res.status(401).send({success:false,error:{code:'UNAUTHORIZED',message:'Invalid QuickNode webhook signature'}});
    let payload: any; try{payload=JSON.parse(raw);}catch{return res.status(400).send({success:false,error:{code:'BAD_REQUEST',message:'Invalid JSON'}});}
    const hints=parseQuickNodeHints(payload);
    let accepted=0;
    for(const [i,h] of hints.entries()){
      const eventId=String(h.eventKey||(req.headers['x-qn-nonce']??'')+':'+h.txHash+':'+i).slice(0,128);
      const ev=await prisma.webhookEvent.upsert({where:{provider_eventId:{provider:'quicknode',eventId}},update:{},create:{provider:'quicknode',eventId,network:h.network,topic:'QUICKNODE_HINT',rawPayload:h as never,signatureVerified:true}});
      if(ev.status==='PROCESSED') continue;
      // Cross-provider dedupe: Alchemy Notify may already have hinted the same
      // tx — enqueueDetected canonicalises the hash and jobService coalesces
      // on 'scan:<network>:<txHash>', so the same deposit from both providers
      // can only ever become one job (and one credit). No early skip here.
      await depositWatcher.enqueueDetected({txHash:h.txHash,network:h.network,asset:h.asset,toAddress:h.toAddress,receivedAmount:'0',confirmations:0});
      accepted++;
    }
    return res.status(200).send({success:true,data:{accepted}});
  });
  // --- Non-EVM chain hints (BTC / TRON / XRP): signature-verified, hint-only. ---
  // Providers with no native push (mempool.space/Esplora has no webhooks,
  // TronGrid has no address webhooks) are fronted by a relay the operator
  // controls (mempool.space WebSocket -> relay, QuickNode/TronHook TRON
  // stream, ValidationCloud/Chainstack XRPL stream, or any forwarder that
  // signs "<ts>.<rawBody>" with CHAIN_WEBHOOK_SECRET). Alchemy Notify does
  // not cover BTC/TRON/XRP/XMR, so these routes close that gap without
  // trusting the hint: every accepted event only enqueues the same
  // DEPOSIT_SCAN_TRANSFER hint the pollers use, and ChainService
  // re-verifies the tx on-chain before any credit. Dedicated paths are
  // registered BEFORE /webhooks/:provider so 'bitcoin'/'tron'/'xrp' are
  // never swallowed by the generic provider route.
  const chainHintHandler = (expectedNetwork: string) => async (req: any, res: any) => {
    const raw = typeof (req as unknown as {rawBody?:unknown}).rawBody==='string'?(req as unknown as {rawBody:string}).rawBody:(typeof req.body==='string'?req.body:JSON.stringify(req.body??{}));
    const secret = env.CHAIN_WEBHOOK_SECRET;
    if (!secret) return res.status(401).send({success:false,error:{code:'UNAUTHORIZED',message:'Chain webhook secret not configured'}});
    const sig = String(req.headers['x-chain-signature'] ?? req.headers['x-webhook-signature'] ?? req.headers['x-alchemy-signature'] ?? '');
    const tsHeader = String(req.headers['x-chain-timestamp'] ?? req.headers['x-webhook-timestamp'] ?? '');
    const ts = tsHeader ? Number(tsHeader) : undefined;
    if (ts !== undefined && (!Number.isFinite(ts) || Math.abs(Math.floor(Date.now()/1000) - ts) > env.CHAIN_WEBHOOK_TOLERANCE_SEC)) {
      return res.status(401).send({success:false,error:{code:'UNAUTHORIZED',message:'Stale chain webhook timestamp'}});
    }
    if (!verifyChainHintSignature(raw, sig, secret, ts)) {
      return res.status(401).send({success:false,error:{code:'UNAUTHORIZED',message:'Invalid chain webhook signature'}});
    }
    let payload: any; try { payload = JSON.parse(raw); } catch { return res.status(400).send({success:false,error:{code:'BAD_REQUEST',message:'Invalid JSON'}}); }
    // Accept a single hint or a batch {events:[...]} / [...] from relays.
    const hints: any[] = Array.isArray(payload) ? payload : (Array.isArray(payload?.events) ? payload.events : [payload]);
    let accepted = 0;
    for (const [i, h] of hints.entries()) {
      const parsed = parseChainHint(h);
      if (!parsed) continue;
      if (parsed.network !== expectedNetwork) continue;
      const provider = 'chain:' + expectedNetwork.toLowerCase();
      const eventId = String(h?.eventId ?? h?.event_id ?? h?.id ?? (parsed.txHash + ':' + i)).slice(0, 128);
      const ev = await prisma.webhookEvent.upsert({ where: { provider_eventId: { provider, eventId } }, update: {}, create: { provider, eventId, network: parsed.network, topic: 'CHAIN_HINT', rawPayload: h as never, signatureVerified: true } });
      if (ev.status === 'PROCESSED') continue;
      await depositWatcher.enqueueDetected({ txHash: parsed.txHash, network: parsed.network, asset: parsed.asset, toAddress: parsed.toAddress, receivedAmount: '0', confirmations: 0 });
      accepted++;
    }
    return res.status(200).send({success:true,data:{accepted}});
  };
  app.post('/webhooks/bitcoin', {...webhookRate}, chainHintHandler('BITCOIN'));
  app.post('/webhooks/tron', {...webhookRate}, chainHintHandler('TRON'));
  app.post('/webhooks/xrp', {...webhookRate}, chainHintHandler('XRP'));
  // --- Generic webhook: NO JWT, signature+timestamp+replay REQUIRED. Raw body needed for HMAC.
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
      await jobService.enqueue('PROCESS_DEPOSIT',{eventId,provider,orderId:payload.orderId,txHash:payload.txHash,network:payload.network,asset:payload.asset,receivedAmount:payload.receivedAmount,confirmations:payload.confirmations,toAddress:payload.toAddress,outputIndex:payload.outputIndex,intentId:payload.intentId});
    } else if(payload.topic==='deposit.detected'&&payload.userId&&!payload.orderId){ await jobService.enqueue('PROCESS_TOPUP',{eventId,provider,userId:payload.userId,txHash:payload.txHash,network:payload.network,asset:payload.asset,receivedAmount:payload.receivedAmount,confirmations:payload.confirmations,toAddress:payload.toAddress,intentId:payload.intentId,outputIndex:payload.outputIndex}); } else if(payload.topic==='deposit.reorg'&&(payload.orderId||payload.intentId)&&payload.txHash){
      await jobService.enqueue('HANDLE_REORG',{eventId,provider,orderId:payload.orderId,intentId:payload.intentId,txHash:payload.txHash});
    }
    // PROCESSED set by job worker after successful credit (crash-safe)
    return res.status(202).send({success:true,data:{accepted:true,eventId}});
  });
}

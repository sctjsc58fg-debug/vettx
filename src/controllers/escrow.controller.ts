
import { FastifyRequest, FastifyReply } from 'fastify';
import { EscrowService } from '../services/escrow.service.js';
import { poolService } from '../services/pool.service.js';
import { DiscussionService } from '../services/discussion.service.js';
import { walletService } from '../services/wallet.service.js';
import prisma from '../utils/prisma.js';
type Req = FastifyRequest & { user?: {id:string; role:never}; body:any; params:any; query:any };
export class EscrowController {
  constructor(private escrow=new EscrowService(), private discussion=new DiscussionService()){}
  depositAddress = async(req:Req,res:FastifyReply)=>{ const r=await walletService.getOrCreateDepositAddress(req.user!.id, req.body.network, req.body.asset); return res.send({success:true,data:r}); };
  payoutAddress = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.registerPayoutAddress(req.user!.id, req.body); return res.status(201).send({success:true,data:r}); };
  setup = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.setupOrder(req.params.id, req.user as never, req.body.network, req.body.asset, String(req.body.amount), req.body.payoutAddress); return res.send({success:true,data:r}); };
  acceptTerms = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.acceptEscrowTerms(req.params.id, req.user as never, req.body?.payoutAddress); return res.send({success:true,data:r}); };
  submitPaymentDetails = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.submitPaymentDetails(req.params.id, req.user as never, req.body); return res.status(201).send({success:true,data:r}); };
  getPaymentDetails = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.getPaymentDetails(req.params.id, req.user as never); return res.send({success:true,data:r}); };
  confirmPaymentDetails = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.confirmPaymentDetails(req.params.id, req.user as never); return res.send({success:true,data:r}); };
  depositIntent = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.getDepositIntent(req.params.id, req.user as never); return res.send({success:true,data:r}); };
  markFiatSent = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.markFiatSent(req.params.id, req.user as never, req.body); return res.send({success:true,data:r}); };
  confirmFiat = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.confirmFiatReceived(req.params.id, req.user as never, req.body); return res.send({success:true,data:r}); };
  dispute = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.openDispute(req.params.id, req.user as never, req.body); return res.status(201).send({success:true,data:r}); };
  disputeProof = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.submitDisputeProof(req.params.id, req.user as never, req.body); return res.send({success:true,data:r}); };
  resolveDispute = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.resolveDispute(req.params.id, req.user as never, req.body); return res.send({success:true,data:r}); };
  cancel = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.cancelOrder(req.params.id, req.user as never); return res.send({success:true,data:r}); };
  discussionCreate = async(req:Req,res:FastifyReply)=>{ const r=await this.discussion.ensureForOrder(req.params.id, req.user as never); return res.status(201).send({success:true,data:r}); };
  discussionPost = async(req:Req,res:FastifyReply)=>{ const r=await this.discussion.post(req.params.id, req.user as never, req.body.content); return res.status(201).send({success:true,data:r}); };
  discussionList = async(req:Req,res:FastifyReply)=>{ const r=await this.discussion.list(req.params.id, req.user as never, req.query.since); return res.send({success:true,data:r}); };
  ledger = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.ledgerForOrder(req.params.id, req.user as never, req.query.page, req.query.limit); return res.send({success:true,...r}); };
  adminOverview = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.adminEscrowOverview(req.query.page, req.query.limit); return res.send({success:true,...r}); };
  topUpIntent = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.topUpIntent(req.user!.id, req.body.network, req.body.asset, req.body.privacyMode, req.body.denomination); return res.status(201).send({success:true,data:r}); };
  walletBalance = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.walletBalance(req.user!.id, req.query.network, req.query.asset); return res.send({success:true,data:{network:req.query.network,asset:req.query.asset,balance:r}}); };
  claimDeposit = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.claimDepositByTxHash(req.user!.id, req.body); return res.send({success:true,data:r}); };
  fundFromBalance = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.fundOrderFromBalance(req.params.id, req.user as never); return res.send({success:true,data:r}); };
  requestWithdrawal = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.requestWithdrawal(req.user!.id, req.body); return res.status(201).send({success:true,data:r}); };
  myWithdrawals = async(req:Req,res:FastifyReply)=>{ const rows=await prisma.withdrawal.findMany({where:{userId:req.user!.id},orderBy:{createdAt:'desc'},take:100}); return res.send({success:true,data:rows}); };
  createBatch = async(req:Req,res:FastifyReply)=>{ const r=await this.escrow.settleBatch(req.user as never, req.body.network, req.body.asset, req.body.withdrawalIds, req.body.memo, req.body.totpCode); return res.status(201).send({success:true,data:r}); };
  listBatches = async(_req:Req,res:FastifyReply)=>{ const rows=await prisma.settlementBatch.findMany({orderBy:{createdAt:'desc'},take:100,include:{withdrawals:true}}); return res.send({success:true,data:rows}); };
  poolDepositIntent = async(req:Req,res:FastifyReply)=>{ const r=await poolService.depositIntent(req.user!.id, req.body.network, req.body.asset, req.body.denomination, req.body.privacyMode); return res.status(201).send({success:true,data:r}); };
  getPrivacySettings = async(req:Req,res:FastifyReply)=>{ const u=await prisma.user.findUniqueOrThrow({where:{id:req.user!.id},select:{privacyModeEnabled:true,privacyMinDelaySec:true,privacyMaxDelaySec:true}}); return res.send({success:true,data:{enabled:u.privacyModeEnabled,minDelaySec:u.privacyMinDelaySec,maxDelaySec:u.privacyMaxDelaySec,privacyExemptNetworks:['MONERO'],note:'Monero (XMR) is always private by design (ring signatures, stealth addresses, RingCT); privacy mode fresh addresses/delays are a no-op there.'}}); };
  setPrivacySettings = async(req:Req,res:FastifyReply)=>{ const { setPrivacySettings } = await import('../services/pool.service.js'); const r=await setPrivacySettings(req.user!.id, req.body); return res.send({success:true,data:{enabled:r.privacyModeEnabled,minDelaySec:r.privacyMinDelaySec,maxDelaySec:r.privacyMaxDelaySec}}); };
  poolFundFromBalance = async(req:Req,res:FastifyReply)=>{ const r=await poolService.fundFromBalance(req.user!.id, req.body); return res.status(201).send({success:true,data:r}); };
  poolNotes = async(req:Req,res:FastifyReply)=>{ const r=await poolService.myNotes(req.user!.id); return res.send({success:true,data:r}); };
  poolWithdraw = async(req:Req,res:FastifyReply)=>{ const r=await poolService.withdraw(req.user!.id, req.body); return res.status(201).send({success:true,data:r}); };
  poolWithdrawal = async(req:Req,res:FastifyReply)=>{ const r=await poolService.myPayout(req.params.id, req.user!.id); return res.send({success:true,data:r}); };
  poolEpochs = async(_req:Req,res:FastifyReply)=>{ const r=await poolService.listEpochs(); return res.send({success:true,data:r}); };
  poolSettleEpoch = async(req:Req,res:FastifyReply)=>{ const r=await poolService.settleEpoch(req.user as never, req.body.network, req.body.asset, req.body.force===true, req.body.totpCode); return res.status(201).send({success:true,data:r}); };

}

import { FastifyRequest, FastifyReply } from 'fastify';
import { ListingService } from '../services/listing.service.js';
import type { CreateListingInput, UpdateListingInput, ListingQueryInput } from '../validators/listing.js';

export class ListingController {
  constructor(private listingService: ListingService) {}

  create = async (request: FastifyRequest<{ Body: CreateListingInput }>, reply: FastifyReply) => {
    const listing = await this.listingService.create(request.user!.id, request.body);
    return reply.status(201).send({ success: true, data: listing });
  };

  update = async (request: FastifyRequest<{ Params: { id: string }; Body: UpdateListingInput }>, reply: FastifyReply) => {
    const listing = await this.listingService.update(request.params.id, request.user!, request.body);
    return reply.send({ success: true, data: listing });
  };

  delete = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    await this.listingService.softDelete(request.params.id, request.user!);
    return reply.send({ success: true, data: { message: 'Listing deleted' } });
  };

  getById = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const listing = await this.listingService.getById(request.params.id, request.user);
    return reply.send({ success: true, data: listing });
  };

  search = async (request: FastifyRequest<{ Querystring: ListingQueryInput }>, reply: FastifyReply) => {
    const result = await this.listingService.search(request.query, request.user);
    return reply.send({ success: true, ...result });
  };

  markSold = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const listing = await this.listingService.markSold(request.params.id, request.user!.id);
    return reply.send({ success: true, data: listing });
  };
}

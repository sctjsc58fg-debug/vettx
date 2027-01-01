// Regression: 2FA enrollment could never succeed because the controller
// dropped the account password. Validators (enrollTotpSchema /
// confirmTotpSchema) and AuthService.assertPassword require it on both
// endpoints; this script pins the controller forwarding it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ctrl = readFileSync(new URL('../src/controllers/auth.controller.ts', import.meta.url), 'utf8');
const routes = readFileSync(new URL('../src/routes/auth.routes.ts', import.meta.url), 'utf8');
const validators = readFileSync(new URL('../src/validators/auth.ts', import.meta.url), 'utf8');
const service = readFileSync(new URL('../src/services/auth.service.ts', import.meta.url), 'utf8');

test('enroll/confirm controllers forward request.body.password', () => {
  assert.ok(ctrl.includes('EnrollTotpInput'), 'controller imports the enroll input type');
  assert.ok(ctrl.includes("request = async (request: FastifyRequest<{ Body: EnrollTotpInput }>, reply: FastifyReply)") || ctrl.includes('enrollTotp = async (request: FastifyRequest<{ Body: EnrollTotpInput }>, reply: FastifyReply)'), 'enrollTotp types its body as EnrollTotpInput');
  assert.ok(ctrl.includes('startTotpEnrollment(request.user!.id, request.body.password)'), 'enroll forwards the password');
  assert.ok(ctrl.includes('confirmTotpEnrollment(request.user!.id, request.body.code, request.body.password)'), 'confirm forwards the password as the 3rd arg');
  assert.ok(!ctrl.includes('startTotpEnrollment(request.user!.id);'), 'old password-less enroll call is gone');
  assert.ok(!ctrl.includes('confirmTotpEnrollment(request.user!.id, request.body.code);'), 'old password-less confirm call is gone');
});

test('routes validate the password and the service still requires it', () => {
  assert.ok(routes.includes("validate(enrollTotpSchema)"), 'enroll is validated');
  assert.ok(routes.includes("validate(confirmTotpSchema)"), 'confirm is validated');
  assert.ok(/enrollTotpSchema = z\.object\(\{ password: z\.string\(\)/.test(validators), 'enroll schema requires password');
  const confirmLine = validators.split('\n').find((l) => l.startsWith('export const confirmTotpSchema')) || '';
  assert.ok(confirmLine.includes('code:') && confirmLine.includes('password: z.string()'), 'confirm schema requires code and password');
  assert.ok(service.includes('async startTotpEnrollment(userId: string, password?: string)'), 'service accepts password');
  assert.ok(service.includes('async confirmTotpEnrollment(userId: string, code: string, password?: string)'), 'service accepts password');
  assert.ok(service.includes('await this.assertPassword(user, password);'), 'service enforces the password');
});

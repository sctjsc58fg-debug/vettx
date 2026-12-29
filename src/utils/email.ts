import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../config/env.js';

let transporter: Transporter | null = null;

function getTransporter(): Transporter {
  if (transporter) return transporter;
  if (!env.SMTP_HOST) {
    // Dev fallback: messages are captured locally, never sent anywhere real.
    transporter = nodemailer.createTransport({ jsonTransport: true });
    return transporter;
  }
  const port = env.SMTP_PORT ?? (env.SMTP_SECURE ? 465 : 587);
  transporter = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port,
    secure: env.SMTP_SECURE ?? port === 465,
    requireTLS: !env.SMTP_SECURE && port !== 465,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
  });
  return transporter;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export async function sendPasswordResetEmail(email: string, token: string) {
  const resetUrl = new URL('/reset-password', env.FRONTEND_URL);
  resetUrl.searchParams.set('token', token);

  const info = await getTransporter().sendMail({
    from: env.SMTP_FROM,
    to: email,
    subject: 'Password Reset Request',
    text: [
      'You requested a password reset. Use this link (valid 1 hour):',
      '',
      resetUrl.toString(),
      '',
      'If you did not request this, ignore this email.',
    ].join('\n'),
    html: [
      '<p>You requested a password reset.</p>',
      '<p><a href="' + escapeHtml(resetUrl.toString()) + '">Reset your password</a> (valid for 1 hour)</p>',
      '<p>If you did not request this, ignore this email.</p>',
    ].join('\n'),
  });

  // Dev capture transport only: never log the mail payload (it contains the reset token).
  return info;
}

/** Email-verification link (valid 24h). Raw token only ever leaves via email. */
export async function sendEmailVerificationEmail(email: string, token: string) {
  const verifyUrl = new URL('/verify-email', env.FRONTEND_URL);
  verifyUrl.searchParams.set('token', token);
  const info = await getTransporter().sendMail({
    from: env.SMTP_FROM,
    to: email,
    subject: 'Verify your email — P2P Marketplace',
    text: [
      'Welcome to P2P Marketplace. Confirm your email address (valid 24 hours):',
      '',
      verifyUrl.toString(),
      '',
      'If you did not create this account, ignore this email.',
    ].join('\n'),
    html: [
      '<p>Welcome to P2P Marketplace.</p>',
      '<p><a href="' + escapeHtml(verifyUrl.toString()) + '">Verify your email</a> (valid for 24 hours)</p>',
      '<p>If you did not create this account, ignore this email.</p>',
    ].join('\n'),
  });
  // Dev capture transport only: never log the mail payload (it contains the verification token).
  return info;
}

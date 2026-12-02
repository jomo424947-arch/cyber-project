import type { Transporter } from 'nodemailer';

export interface OtpEmailPayload {
  to: string;
  fullName: string;
  cafeName: string;
  code: string;
  expiresMinutes: number;
}

type MailSenderFn = (payload: OtpEmailPayload) => Promise<void>;

let _customSenderForTest: MailSenderFn | null = null;
let _transporter: Transporter | null = null;
let _transporterKey = '';

/** Test hook: lets automated tests capture OTP emails without an external SMTP server. */
export function setMailSenderForTest(fn: MailSenderFn | null): void {
  _customSenderForTest = fn;
}

export function isSmtpConfigured(): boolean {
  if (_customSenderForTest) return true;
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function getTransporter(): Transporter {
  const host = process.env.SMTP_HOST?.trim();
  const port = Number(process.env.SMTP_PORT) || 587;
  const secure = process.env.SMTP_SECURE === 'true' || port === 465;
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS;

  if (!host || !user || !pass) {
    throw new Error('SMTP is not configured. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, and SMTP_FROM in server/.env.');
  }

  const key = `${host}:${port}:${secure}:${user}`;
  if (_transporter && _transporterKey === key) {
    return _transporter;
  }

  // Lazy-load nodemailer only when SMTP is actually used (saves Desktop cold-start I/O inside app.asar)
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const nodemailer = require('nodemailer') as typeof import('nodemailer');
  _transporter = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: { user, pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });
  _transporterKey = key;
  return _transporter;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Sends a bilingual (Arabic + English) 6-digit verification code via the
 * configured SMTP provider (never Supabase's default mailer).
 * Never logs the OTP code.
 */
export async function sendSignupOtpEmail(payload: OtpEmailPayload): Promise<void> {
  if (_customSenderForTest) {
    await _customSenderForTest(payload);
    return;
  }

  const transporter = getTransporter();
  const from = process.env.SMTP_FROM?.trim() || process.env.SMTP_USER!.trim();
  const safeName = escapeHtml(payload.fullName);
  const safeCafe = escapeHtml(payload.cafeName);
  const safeCode = escapeHtml(payload.code);

  const subject = `كود تفعيل حساب CCMS (${payload.cafeName}) — Verification Code`;

  const text = [
    `مرحباً ${payload.fullName}،`,
    `كود تفعيل حساب "${payload.cafeName}" على نظام CCMS هو: ${payload.code}`,
    `الكود صالح لمدة ${payload.expiresMinutes} دقائق فقط. لا تشارك هذا الكود مع أي شخص.`,
    '',
    `Hello ${payload.fullName},`,
    `Your CCMS verification code for "${payload.cafeName}" is: ${payload.code}`,
    `This code expires in ${payload.expiresMinutes} minutes. Never share this code with anyone.`,
  ].join('\n');

  const html = `
    <div style="font-family: Arial, 'Segoe UI', Tahoma, sans-serif; max-width: 520px; margin: 0 auto; background: #0f172a; color: #f8fafc; border-radius: 14px; overflow: hidden; border: 1px solid #1e293b;">
      <div style="padding: 24px 28px; background: linear-gradient(135deg, #0ea5e9, #6366f1); text-align: center;">
        <h1 style="margin: 0; font-size: 22px; color: #ffffff; letter-spacing: 0.5px;">CCMS</h1>
        <p style="margin: 6px 0 0; font-size: 13px; color: #e0f2fe;">تفعيل حسابك الجديد • Verify Your Account</p>
      </div>
      <div style="padding: 28px; direction: rtl; text-align: right;">
        <p style="margin: 0 0 12px; font-size: 15px; color: #e2e8f0;">مرحباً <strong>${safeName}</strong>،</p>
        <p style="margin: 0 0 20px; font-size: 14px; color: #cbd5e1; line-height: 1.7;">
          شكراً لتسجيل <strong>${safeCafe}</strong> في نظام CCMS. استخدم كود التفعيل التالي لإكمال إنشاء الحساب وبدء التجربة المجانية:
        </p>
        <div style="background: #1e293b; border: 1px dashed #38bdf8; border-radius: 12px; padding: 18px; text-align: center; margin: 20px 0;">
          <span style="font-size: 32px; font-weight: 800; letter-spacing: 10px; color: #38bdf8; font-family: monospace;">${safeCode}</span>
        </div>
        <p style="margin: 0 0 20px; font-size: 13px; color: #94a3b8;">
          صالح لمدة <strong>${payload.expiresMinutes} دقائق</strong> فقط. إذا لم تقم بطلب هذا الحساب، تجاهل هذه الرسالة.
        </p>
        <hr style="border: none; border-top: 1px solid #1e293b; margin: 20px 0;" />
        <div style="direction: ltr; text-align: left; font-size: 13px; color: #94a3b8; line-height: 1.6;">
          <p style="margin: 0 0 6px; color: #cbd5e1;">Hello <strong>${safeName}</strong>,</p>
          <p style="margin: 0;">Use verification code <strong style="color: #38bdf8;">${safeCode}</strong> to verify <strong>${safeCafe}</strong> and start your trial. Valid for ${payload.expiresMinutes} minutes.</p>
        </div>
      </div>
    </div>
  `;

  await transporter.sendMail({
    from,
    to: payload.to,
    subject,
    text,
    html,
  });
}

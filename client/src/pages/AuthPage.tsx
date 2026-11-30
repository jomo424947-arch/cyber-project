import { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth, getRoleHomePath } from '../context/AuthContext';
import { dataService } from '../services';
import { apiErrorMessage } from '../services/http';
import { useLanguage } from '../context/LanguageContext';
import { useSystemSettings } from '../context/SystemSettingsContext';
import { validateEgyptianMobile, getOrCreateClientDeviceId } from '../utils/licenseToken';
import type { User } from '../types';

const REMEMBER_ME_KEY = 'ccms_remember_me';
const REMEMBERED_EMAIL_KEY = 'ccms_remembered_email';

// ─── View Types ──────────────────────────────────────────────────────────────
type View = 'login' | 'signup' | 'verify-otp' | 'forgot' | 'reset' | 'verify' | 'activate' | 'suspended';

interface AuthPageProps {
  forceView?: 'activate' | 'suspended';
}

// ─── Main Component ──────────────────────────────────────────────────────────
export default function AuthPage({ forceView }: AuthPageProps = {}) {
  const { setUser, activate, publicConfig, refreshLicenseNow, openSubscribeModal } = useAuth();
  const { systemName, systemLogoUrl } = useSystemSettings();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { t, language } = useLanguage();
  const isAr = language === 'ar';
  const trialDays = publicConfig.commercial.trial_days || 2;

  // Determine initial view from URL search params (e.g. ?view=reset&token=…)
  const initialView = (searchParams.get('view') as View | null) ?? 'login';
  const urlToken = searchParams.get('token') ?? '';
  const oauthError = searchParams.get('error');

  const [view, setView] = useState<View>(forceView || initialView);

  useEffect(() => {
    if (forceView) {
      setView(forceView);
    }
  }, [forceView]);

  const passwordInputRef = useRef<HTMLInputElement>(null);

  // Form state
  const [email, setEmail] = useState(() => {
    try {
      const isRemembered = localStorage.getItem(REMEMBER_ME_KEY) === 'true';
      return isRemembered ? (localStorage.getItem(REMEMBERED_EMAIL_KEY) || '') : '';
    } catch {
      return '';
    }
  });
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [cafeName, setCafeName] = useState('');
  const [phone, setPhone] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [resendCooldown, setResendCooldown] = useState(0);
  const [resetToken, setResetToken] = useState(urlToken);
  const [newPassword, setNewPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(() => {
    try {
      return localStorage.getItem(REMEMBER_ME_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [showPassword, setShowPassword] = useState(false);

  // UI state
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(oauthError ? 'Google sign-in failed. Please try again.' : null);
  const [success, setSuccess] = useState<string | null>(null);

  const resetForm = useCallback(() => {
    setError(null);
    setSuccess(null);
  }, []);

  const switchView = useCallback((next: View) => {
    resetForm();
    setView(next);
  }, [resetForm]);

  // Countdown timer for OTP resend cooldown
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setInterval(() => {
      setResendCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  // If email was remembered, automatically shift focus to the password field
  useEffect(() => {
    if (view === 'login' && email.trim()) {
      const timer = setTimeout(() => {
        passwordInputRef.current?.focus();
      }, 60);
      return () => clearTimeout(timer);
    }
  }, [view]);

  // Auto-detect reset password token from URL hash (Supabase email links)

  useEffect(() => {
    const hash = window.location.hash;
    if (hash) {
      const params = new URLSearchParams(hash.slice(1));
      const type = params.get('type');
      const tokenHash = params.get('token_hash') ?? params.get('access_token') ?? '';

      if (type === 'recovery' && tokenHash) {
        setResetToken(tokenHash);
        setView('reset');
        // Clean up the URL hash
        window.history.replaceState(null, '', window.location.pathname);
      } else if (type === 'email' && tokenHash) {
        setView('verify');
        handleVerifyToken(tokenHash);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSuccess = (u: User) => {
    setUser(u);
    navigate(getRoleHomePath(u.role), { replace: true });
  };

  const handleRememberMeChange = (checked: boolean) => {
    setRememberMe(checked);
    if (!checked) {
      try {
        localStorage.removeItem(REMEMBER_ME_KEY);
        localStorage.removeItem(REMEMBERED_EMAIL_KEY);
      } catch {
        // ignore
      }
    }
  };

  // ─── Login ────────────────────────────────────────────────────────────────
  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    resetForm();
    if (!email.trim() || !password) { setError('Email and password are required.'); return; }

    setLoading(true);
    try {
      const trimmedEmail = email.trim();
      const { user } = await dataService.login(trimmedEmail, password, rememberMe);

      try {
        if (rememberMe) {
          localStorage.setItem(REMEMBER_ME_KEY, 'true');
          localStorage.setItem(REMEMBERED_EMAIL_KEY, trimmedEmail);
        } else {
          localStorage.removeItem(REMEMBER_ME_KEY);
          localStorage.removeItem(REMEMBERED_EMAIL_KEY);
        }
      } catch (storageErr) {
        console.warn('[auth] Could not persist credentials to localStorage:', storageErr);
      }

      handleSuccess(user);
    } catch (err: any) {
      const code = err?.response?.data?.error?.code;
      if (code === 'EMAIL_NOT_VERIFIED') {
        setError(
          isAr
            ? 'حسابك بانتظار التفعيل. أدخل كود التفعيل المرسل لبريدك الإلكتروني.'
            : 'Your account is pending verification. Enter the 6-digit code sent to your email.'
        );
        setView('verify-otp');
      } else {
        setError(apiErrorMessage(err, isAr ? 'البريد الإلكتروني أو كلمة المرور غير صحيحة.' : 'Invalid email or password.'));
      }
    } finally {
      setLoading(false);
    }
  };

  // ─── Self-Service Signup (Step 1: Validate & Send 6-Digit OTP) ───────────
  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    resetForm();

    if (fullName.trim().length < 2) {
      setError(isAr ? 'يرجى إدخال الاسم الكامل (حرفين على الأقل).' : 'Full name is required (at least 2 characters).');
      return;
    }
    if (cafeName.trim().length < 2) {
      setError(isAr ? 'يرجى إدخال اسم الكافيه أو الصالة.' : 'Café / lounge name is required.');
      return;
    }
    const phoneCheck = validateEgyptianMobile(phone);
    if (!phoneCheck.valid) {
      setError(isAr ? (phoneCheck.errorAr || 'رقم الموبايل غير صحيح.') : (phoneCheck.errorEn || 'Invalid Egyptian mobile number.'));
      return;
    }
    if (!email.trim() || !email.includes('@')) {
      setError(isAr ? 'يرجى إدخال بريد إلكتروني صحيح.' : 'Please enter a valid email address.');
      return;
    }
    if (password.length < 8) {
      setError(isAr ? 'كلمة المرور يجب أن تكون 8 أحرف على الأقل.' : 'Password must be at least 8 characters.');
      return;
    }
    if (password !== confirmPassword) {
      setError(isAr ? 'كلمة المرور وتأكيدها غير متطابقين.' : 'Passwords do not match.');
      return;
    }

    setLoading(true);
    try {
      const deviceId = await getOrCreateClientDeviceId();
      const result = await dataService.signupSelfService({
        fullName: fullName.trim(),
        cafeName: cafeName.trim(),
        phone: phone.trim(),
        email: email.trim(),
        password,
        deviceId,
      });

      if (result.requiresVerification) {
        setOtpCode('');
        setResendCooldown(result.resendCooldownSeconds || 60);
        setSuccess(
          isAr
            ? `تم إرسال كود تفعيل من 6 أرقام إلى ${result.email}`
            : `A 6-digit verification code was sent to ${result.email}`
        );
        setView('verify-otp');
      }
    } catch (err: any) {
      const retry = err?.response?.data?.error?.retryAfterSeconds;
      if (retry && typeof retry === 'number') setResendCooldown(retry);
      setError(apiErrorMessage(err, isAr ? 'تعذر إنشاء الحساب. حاول مرة أخرى.' : 'Could not create account. Please try again.'));
    } finally {
      setLoading(false);
    }
  };

  // ─── Self-Service Signup (Step 2: Verify 6-Digit OTP) ────────────────────
  const handleVerifySignupOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    resetForm();
    const cleaned = otpCode.replace(/\D/g, '');
    if (cleaned.length !== 6) {
      setError(isAr ? 'يرجى إدخال كود التفعيل المكون من 6 أرقام.' : 'Please enter the 6-digit verification code.');
      return;
    }

    setLoading(true);
    try {
      const deviceId = await getOrCreateClientDeviceId();
      const result = await dataService.verifySignupOtp({
        email: email.trim(),
        code: cleaned,
        password: password || undefined,
        deviceId,
      });

      if (result.user) {
        setUser(result.user);
        await refreshLicenseNow().catch(() => {});
        if (result.trialBlocked) {
          openSubscribeModal();
        }
        navigate(getRoleHomePath(result.user.role), { replace: true });
      }
    } catch (err) {
      setError(apiErrorMessage(err, isAr ? 'كود التفعيل غير صحيح أو منتهي الصلاحية.' : 'Invalid or expired verification code.'));
    } finally {
      setLoading(false);
    }
  };

  const handleResendOtp = async () => {
    if (resendCooldown > 0 || !email.trim()) return;
    resetForm();
    setLoading(true);
    try {
      const res = await dataService.resendSignupOtp(email.trim());
      setResendCooldown(res.resendCooldownSeconds || 60);
      setSuccess(isAr ? 'تم إرسال كود تفعيل جديد إلى بريدك الإلكتروني.' : 'A new 6-digit code has been sent to your email.');
    } catch (err: any) {
      const retry = err?.response?.data?.error?.retryAfterSeconds;
      if (retry && typeof retry === 'number') setResendCooldown(retry);
      setError(apiErrorMessage(err, isAr ? 'تعذر إعادة إرسال الكود.' : 'Could not resend verification code.'));
    } finally {
      setLoading(false);
    }
  };

  // ─── Forgot Password ──────────────────────────────────────────────────────
  const handleForgot = async (e: React.FormEvent) => {
    e.preventDefault();
    resetForm();
    if (!email.trim()) { setError('Please enter your email address.'); return; }

    setLoading(true);
    try {
      const { message } = await dataService.forgotPassword(email.trim());
      setSuccess(message);
    } catch (err) {
      setError(apiErrorMessage(err, 'Failed to send reset email. Please try again.'));
    } finally {
      setLoading(false);
    }
  };

  // ─── Reset Password ───────────────────────────────────────────────────────
  const handleReset = async (e: React.FormEvent) => {
    e.preventDefault();
    resetForm();
    if (!resetToken) { setError('Reset token is missing. Please use the link from your email.'); return; }
    if (newPassword.length < 8) { setError('Password must be at least 8 characters.'); return; }

    setLoading(true);
    try {
      const { message } = await dataService.resetPassword(resetToken, newPassword);
      setSuccess(message);
      setTimeout(() => switchView('login'), 2000);
    } catch (err) {
      setError(apiErrorMessage(err, 'Reset failed. The link may have expired. Please request a new one.'));
    } finally {
      setLoading(false);
    }
  };

  // ─── Verify Email ─────────────────────────────────────────────────────────
  const handleVerifyToken = async (token: string) => {
    setLoading(true);
    try {
      const { user, message } = await dataService.verifyEmail(token);
      setSuccess(message);
      setTimeout(() => handleSuccess(user), 1500);
    } catch (err) {
      setError(apiErrorMessage(err, 'Verification failed. The link may have expired.'));
    } finally {
      setLoading(false);
    }
  };

  // ─── License Activation ───────────────────────────────────────────────────
  const handleActivate = async (e: React.FormEvent) => {
    e.preventDefault();
    resetForm();
    if (!email.trim() || !password) {
      setError('Owner email and cloud password are required.');
      return;
    }

    setLoading(true);
    try {
      await activate(email.trim(), password);
      setSuccess('Application activated successfully! Redirecting...');
      setTimeout(() => {
        navigate('/dashboard', { replace: true });
      }, 1500);
    } catch (err) {
      setError(apiErrorMessage(err, 'Activation failed. Check your cloud credentials and internet connection.'));
    } finally {
      setLoading(false);
    }
  };

  // ─── Render ───────────────────────────────────────────────────────────────
  return (
    <div className="auth-page">
      <div className="auth-card">
        {/* ─── Right Panel ─────────────────────────────────────── */}
        <section className="auth-right" style={{ flex: 1 }}>
          <div className="auth-form-wrapper">

            {/* ── Login ── */}
            {view === 'login' && (
              <>
                {systemLogoUrl || (systemName && systemName !== 'CCMS') ? (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '12px', marginBottom: '18px' }}>
                    {systemLogoUrl && (
                      <img
                        src={systemLogoUrl}
                        alt="Logo"
                        style={{
                          width: '56px',
                          height: '56px',
                          borderRadius: '14px',
                          objectFit: 'contain',
                          background: '#06080a',
                          border: '1px solid rgba(0, 194, 255, 0.3)',
                          boxShadow: '0 0 18px rgba(0, 194, 255, 0.18)',
                        }}
                      />
                    )}
                    {systemName && systemName !== 'CCMS' && (
                      <span style={{ fontSize: '20px', fontWeight: 800, color: 'var(--accent-cyan)', fontFamily: 'Space Grotesk, sans-serif' }}>
                        {systemName}
                      </span>
                    )}
                  </div>
                ) : null}

                <h2 className="auth-form-title">{t('sign_in_title')}</h2>
                <p className="auth-form-subtitle">{t('sign_in_subtitle')}</p>

                <form onSubmit={handleLogin} className="auth-form" noValidate>
                  <Field label={t('employee_email')}>
                    <input
                      id="auth-email"
                      type="email"
                      className="ccms-input"
                      placeholder="you@cafe.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      autoComplete="username email"
                      autoFocus={!email}
                    />
                  </Field>

                  <Field label={t('password')}>
                    <div className="password-wrapper">
                      <input
                        ref={passwordInputRef}
                        id="auth-password"
                        type={showPassword ? 'text' : 'password'}
                        className="ccms-input"
                        placeholder="••••••••"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        autoComplete="current-password"
                        autoFocus={!!email}
                      />
                      <button type="button" className="pw-toggle" onClick={() => setShowPassword(v => !v)} tabIndex={-1} aria-label="Toggle password visibility">
                        {showPassword ? <EyeOffIcon /> : <EyeIcon />}
                      </button>
                    </div>
                  </Field>

                  <div className="auth-row">
                    <label className="remember-label">
                      <input
                        type="checkbox"
                        checked={rememberMe}
                        onChange={(e) => handleRememberMeChange(e.target.checked)}
                        className="remember-checkbox"
                      />
                      <span>{t('remember_me')}</span>
                    </label>
                  </div>

                  {error && <AlertBox type="error" message={error} />}
                  {success && <AlertBox type="success" message={success} />}

                  <button type="submit" className="ccms-btn ccms-btn-primary auth-submit" disabled={loading}>
                    {loading ? <Spinner /> : null}
                    {t('sign_in')}
                  </button>
                </form>

                <div style={{ marginTop: '20px', paddingTop: '16px', borderTop: '1px solid rgba(255,255,255,0.06)', textAlign: 'center', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <button
                    type="button"
                    className="ccms-btn"
                    onClick={() => switchView('signup')}
                    style={{
                      fontSize: '13px',
                      background: 'rgba(14, 165, 233, 0.12)',
                      border: '1px solid rgba(14, 165, 233, 0.35)',
                      color: '#38bdf8',
                      fontWeight: 700,
                      padding: '10px 14px',
                      borderRadius: '10px',
                    }}
                  >
                    {isAr
                      ? `حساب جديد؟ سجّل الآن وابدأ تجربة مجانية لمدة ${trialDays} أيام`
                      : `New to CCMS? Sign up & start your ${trialDays}-day free trial`}
                  </button>

                  <button
                    type="button"
                    className="auth-link-btn"
                    onClick={() => switchView('activate')}
                    style={{ fontSize: '13px', color: 'var(--accent-cyan)', fontWeight: 600 }}
                  >
                    {language === 'ar' ? ' تفعيل ترخيص / حساب سايبر جديد على هذا الجهاز' : ' Activate new license / cafe account on this device'}
                  </button>

                  <button
                    type="button"
                    className="auth-link-btn"
                    onClick={() => navigate('/download')}
                    style={{
                      fontSize: '13px',
                      color: 'var(--text-secondary)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '6px',
                    }}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: '16px', color: 'var(--accent-cyan)' }}>
                      download
                    </span>
                    <span>
                      {language === 'ar' ? 'تنزيل تطبيق سطح المكتب (Windows)' : 'Download Desktop App (Windows)'}
                    </span>
                  </button>
                </div>
              </>
            )}

            {/* ── Sign Up (Self-Service with Required Egyptian Mobile + OTP) ── */}
            {view === 'signup' && (
              <>
                <h2 className="auth-form-title">
                  {isAr ? 'إنشاء حساب كافيه جديد' : 'Create your CCMS account'}
                </h2>
                <p className="auth-form-subtitle">
                  {isAr
                    ? `سجّل بياناتك واحصل على فترة تجريبية مجانية لمدة ${trialDays} أيام فور تفعيل البريد.`
                    : `Register your lounge and get an automatic ${trialDays}-day free trial after email verification.`}
                </p>

                <form onSubmit={handleSignup} className="auth-form" noValidate>
                  <Field label={isAr ? 'الاسم الكامل *' : 'Full Name *'}>
                    <input
                      id="auth-fullname"
                      type="text"
                      className="ccms-input"
                      placeholder={isAr ? 'مثال: أحمد محمد' : 'Ahmed Mohamed'}
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      autoComplete="name"
                      autoFocus
                    />
                  </Field>

                  <Field label={isAr ? 'اسم الكافيه / صالة الألعاب *' : 'Café / Lounge Name *'}>
                    <input
                      id="auth-cafename"
                      type="text"
                      className="ccms-input"
                      placeholder={isAr ? 'مثال: سايبر الأبطال' : 'Champions Gaming Lounge'}
                      value={cafeName}
                      onChange={(e) => setCafeName(e.target.value)}
                    />
                  </Field>

                  <Field
                    label={isAr ? 'رقم الموبايل / واتساب (مصري) *' : 'Mobile / WhatsApp Number (Egypt) *'}
                    hint={isAr ? 'مطلوب — يبدأ بـ 010 أو 011 أو 012 أو 015' : 'Required — starts with 010, 011, 012, or 015 (11 digits)'}
                  >
                    <input
                      id="auth-phone"
                      type="tel"
                      dir="ltr"
                      className="ccms-input"
                      placeholder="01012345678"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      autoComplete="tel"
                    />
                  </Field>

                  <Field label={isAr ? 'البريد الإلكتروني *' : 'Email *'}>
                    <input
                      id="auth-signup-email"
                      type="email"
                      dir="ltr"
                      className="ccms-input"
                      placeholder="you@cafe.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      autoComplete="email"
                    />
                  </Field>

                  <Field
                    label={isAr ? 'كلمة المرور *' : 'Password *'}
                    hint={isAr ? '8 أحرف على الأقل — تُستخدم أيضاً لتسجيل الدخول من تطبيق الديسكتوب.' : 'At least 8 characters — also used to log in on the Desktop app.'}
                  >
                    <div className="password-wrapper">
                      <input
                        id="auth-signup-password"
                        type={showPassword ? 'text' : 'password'}
                        className="ccms-input"
                        placeholder="••••••••"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        autoComplete="new-password"
                      />
                      <button type="button" className="pw-toggle" onClick={() => setShowPassword(v => !v)} tabIndex={-1} aria-label="Toggle password visibility">
                        {showPassword ? <EyeOffIcon /> : <EyeIcon />}
                      </button>
                    </div>
                    {password.length > 0 && <PasswordStrength password={password} />}
                  </Field>

                  <Field label={isAr ? 'تأكيد كلمة المرور *' : 'Confirm Password *'}>
                    <input
                      id="auth-confirm-password"
                      type={showPassword ? 'text' : 'password'}
                      className="ccms-input"
                      placeholder="••••••••"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      autoComplete="new-password"
                    />
                  </Field>

                  {error && <AlertBox type="error" message={error} />}
                  {success && <AlertBox type="success" message={success} />}

                  <button type="submit" className="ccms-btn ccms-btn-primary auth-submit" disabled={loading}>
                    {loading ? <Spinner /> : null}
                    {isAr ? 'إرسال كود التفعيل والمتابعة' : 'Send Verification Code & Continue'}
                  </button>
                </form>

                <p className="auth-foot">
                  {isAr ? 'لديك حساب بالفعل؟ ' : 'Already have an account? '}
                  <button className="auth-link-btn" onClick={() => switchView('login')}>
                    {isAr ? 'تسجيل الدخول' : 'Sign in'}
                  </button>
                </p>
              </>
            )}

            {/* ── Verify Signup OTP (Step 2) ── */}
            {view === 'verify-otp' && (
              <>
                <button className="auth-back-btn" onClick={() => switchView('signup')}>
                  {isAr ? '→ العودة لبيانات التسجيل' : '← Back to registration'}
                </button>
                <h2 className="auth-form-title">
                  {isAr ? 'تفعيل البريد الإلكتروني' : 'Verify Your Email'}
                </h2>
                <p className="auth-form-subtitle">
                  {isAr
                    ? `أدخل كود التفعيل المكون من 6 أرقام المرسل إلى ${email || 'بريدك الإلكتروني'}.`
                    : `Enter the 6-digit verification code sent to ${email || 'your email'}.`}
                </p>

                <form onSubmit={handleVerifySignupOtp} className="auth-form" noValidate>
                  {!email && (
                    <Field label={isAr ? 'البريد الإلكتروني' : 'Email'}>
                      <input
                        type="email"
                        dir="ltr"
                        className="ccms-input"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                      />
                    </Field>
                  )}

                  <Field
                    label={isAr ? 'كود التفعيل (6 أرقام)' : 'Verification Code (6 digits)'}
                    hint={isAr ? 'صالح لمدة 10 دقائق.' : 'Valid for 10 minutes.'}
                  >
                    <input
                      id="auth-otp-code"
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      dir="ltr"
                      className="ccms-input"
                      placeholder="123456"
                      style={{ textAlign: 'center', fontSize: '22px', letterSpacing: '8px', fontWeight: 700 }}
                      value={otpCode}
                      onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      autoFocus
                    />
                  </Field>

                  {error && <AlertBox type="error" message={error} />}
                  {success && <AlertBox type="success" message={success} />}

                  <button type="submit" className="ccms-btn ccms-btn-primary auth-submit" disabled={loading || otpCode.length !== 6}>
                    {loading ? <Spinner /> : null}
                    {isAr ? 'تأكيد الكود وبدء التجربة المجانية' : 'Verify Code & Start Free Trial'}
                  </button>
                </form>

                <div style={{ marginTop: '16px', textAlign: 'center' }}>
                  <button
                    type="button"
                    className="auth-link-btn"
                    disabled={loading || resendCooldown > 0}
                    onClick={handleResendOtp}
                    style={{ opacity: resendCooldown > 0 ? 0.55 : 1 }}
                  >
                    {resendCooldown > 0
                      ? (isAr ? `إعادة إرسال الكود بعد ${resendCooldown} ثانية` : `Resend code in ${resendCooldown}s`)
                      : (isAr ? 'لم يصلك الكود؟ إعادة إرسال كود جديد' : "Didn't receive a code? Resend")}
                  </button>
                </div>
              </>
            )}

            {/* ── Forgot Password ── */}
            {view === 'forgot' && (
              <>
                <button className="auth-back-btn" onClick={() => switchView('login')}>
                  ← Back to sign in
                </button>
                <h2 className="auth-form-title">Forgot your password?</h2>
                <p className="auth-form-subtitle">
                  Enter your email and we'll send you a secure link to reset your password.
                </p>

                <form onSubmit={handleForgot} className="auth-form" noValidate>
                  <Field label="Email">
                    <input
                      id="auth-forgot-email"
                      type="email"
                      className="ccms-input"
                      placeholder="you@cafe.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      autoComplete="email"
                      autoFocus
                    />
                  </Field>

                  {error && <AlertBox type="error" message={error} />}
                  {success && <AlertBox type="success" message={success} />}

                  <button type="submit" className="ccms-btn ccms-btn-primary auth-submit" disabled={loading || !!success}>
                    {loading ? <Spinner /> : null}
                    Send Reset Link
                  </button>
                </form>
              </>
            )}

            {/* ── Reset Password ── */}
            {view === 'reset' && (
              <>
                <h2 className="auth-form-title">Set a new password</h2>
                <p className="auth-form-subtitle">Enter your new password below.</p>

                <form onSubmit={handleReset} className="auth-form" noValidate>
                  <Field label="New Password" hint="At least 8 characters.">
                    <div className="password-wrapper">
                      <input
                        id="auth-new-password"
                        type={showPassword ? 'text' : 'password'}
                        className="ccms-input"
                        placeholder="••••••••"
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        autoComplete="new-password"
                        autoFocus
                      />
                      <button type="button" className="pw-toggle" onClick={() => setShowPassword(v => !v)} tabIndex={-1} aria-label="Toggle password visibility">
                        {showPassword ? <EyeOffIcon /> : <EyeIcon />}
                      </button>
                    </div>
                    {newPassword.length > 0 && <PasswordStrength password={newPassword} />}
                  </Field>

                  {error && <AlertBox type="error" message={error} />}
                  {success && <AlertBox type="success" message={success} />}

                  <button type="submit" className="ccms-btn ccms-btn-primary auth-submit" disabled={loading || !!success}>
                    {loading ? <Spinner /> : null}
                    Update Password
                  </button>
                </form>
              </>
            )}

            {/* ── Email Verification ── */}
            {view === 'verify' && (
              <div className="auth-verify-box">
                {loading ? (
                  <>
                    <div className="auth-verify-icon pulse"><span className="material-symbols-outlined" style={{ fontSize: '32px' }}>mail</span></div>
                    <h2 className="auth-form-title">Verifying your email…</h2>
                    <Spinner />
                  </>
                ) : success ? (
                  <>
                    <div className="auth-verify-icon success-icon"><span className="material-symbols-outlined" style={{ fontSize: '32px' }}>check</span></div>
                    <h2 className="auth-form-title">Email Verified!</h2>
                    <p className="auth-form-subtitle">{success}</p>
                    <p className="auth-form-subtitle" style={{ opacity: 0.6 }}>Redirecting you…</p>
                  </>
                ) : (
                  <>
                    <div className="auth-verify-icon error-icon"><span className="material-symbols-outlined" style={{ fontSize: '32px' }}>close</span></div>
                    <h2 className="auth-form-title">Verification Failed</h2>
                    {error && <AlertBox type="error" message={error} />}
                    <button className="ccms-btn ccms-btn-primary auth-submit" onClick={() => switchView('login')}>
                      Back to sign in
                    </button>
                  </>
                )}
              </div>
            )}

            {/* ── License Activation ── */}
            {view === 'activate' && (
              <>
                <button className="auth-back-btn" onClick={() => switchView('login')}>
                  {language === 'ar' ? '← العودة لتسجيل الدخول' : '← Back to sign in'}
                </button>

                <h2 className="auth-form-title">
                  {language === 'ar' ? 'تفعيل ترخيص السايبر (CCMS)' : 'Activate CCMS License'}
                </h2>
                <p className="auth-form-subtitle">
                  {language === 'ar'
                    ? 'أدخل البريد الإلكتروني للمالك وكلمة المرور السحابية لربط وتفعيل هذا الجهاز بالحساب المطلوب.'
                    : 'Enter your cloud owner credentials to link and activate this cyber café device.'}
                </p>

                <form onSubmit={handleActivate} className="auth-form" noValidate>
                  <Field label={language === 'ar' ? 'البريد الإلكتروني للمالك' : 'Owner Email'}>
                    <input
                      id="auth-activate-email"
                      type="email"
                      className="ccms-input"
                      placeholder="owner@cafe.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      autoComplete="email"
                      autoFocus
                    />
                  </Field>

                  <Field label={language === 'ar' ? 'كلمة المرور السحابية' : 'Cloud Password'}>
                    <div className="password-wrapper">
                      <input
                        id="auth-activate-password"
                        type={showPassword ? 'text' : 'password'}
                        className="ccms-input"
                        placeholder="••••••••"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        autoComplete="current-password"
                      />
                      <button type="button" className="pw-toggle" onClick={() => setShowPassword(v => !v)} tabIndex={-1} aria-label="Toggle password visibility">
                        {showPassword ? <EyeOffIcon /> : <EyeIcon />}
                      </button>
                    </div>
                  </Field>

                  {error && <AlertBox type="error" message={error} />}
                  {success && <AlertBox type="success" message={success} />}

                  <button type="submit" className="ccms-btn ccms-btn-primary auth-submit" disabled={loading}>
                    {loading ? <Spinner /> : null}
                    {language === 'ar' ? 'تفعيل وتأكيد الجهاز' : 'Activate Software'}
                  </button>
                </form>
              </>
            )}

            {/* ── License Suspended / Blocked ── */}
            {view === 'suspended' && (
              <div className="auth-verify-box">
                <div className="auth-verify-icon error-icon" style={{ borderColor: '#ef4444', color: '#ef4444' }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '32px' }}>block</span>
                </div>
                <h2 className="auth-form-title" style={{ color: '#ef4444', marginTop: '16px' }}>
                  {isAr ? 'تم إيقاف الحساب / الاشتراك' : 'Account / Subscription Suspended'}
                </h2>
                <p className="auth-form-subtitle" style={{ textAlign: 'center', marginTop: '10px' }}>
                  {isAr
                    ? 'اشتراك هذا المكان موقوف أو منتهي حالياً. تواصل مع فريق الدعم عبر واتساب لإعادة التفعيل فوراً.'
                    : 'Your subscription for this cyber café is currently suspended or blocked. Please contact CCMS support on WhatsApp to renew.'}
                </p>
                <div style={{ marginTop: '16px', display: 'flex', flexDirection: 'column', gap: '8px', width: '100%' }}>
                  {(publicConfig.commercial.whatsapp_numbers || []).map((w, idx) => (
                    <a
                      key={idx}
                      href={`https://wa.me/${w.wa}?text=${encodeURIComponent(isAr ? `مرحباً، أحتاج مساعدة لتفعيل حسابي في CCMS (${email || ''})` : `Hello, I need help activating my CCMS account (${email || ''})`)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="ccms-btn"
                      style={{
                        background: 'rgba(37, 211, 102, 0.14)',
                        border: '1px solid rgba(37, 211, 102, 0.4)',
                        color: '#4ade80',
                        textDecoration: 'none',
                        justifyContent: 'center',
                      }}
                    >
                      {isAr ? `واتساب: ${w.phone}` : `WhatsApp: ${w.phone}`}
                    </a>
                  ))}
                </div>
              </div>
            )}

          </div>
        </section>
      </div>

      <style>{authStyles}</style>
    </div>
  );
}

// ─── Sub-Components ───────────────────────────────────────────────────────────

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="auth-field">
      <label className="auth-label ccms-eyebrow">{label}</label>
      {children}
      {hint && <span className="auth-hint">{hint}</span>}
    </div>
  );
}

function AlertBox({ type, message }: { type: 'error' | 'success'; message: string }) {
  return (
    <div className={`auth-alert auth-alert-${type}`} role="alert">
      <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>{type === 'error' ? 'warning' : 'check'}</span>
      {message}
    </div>
  );
}

function Spinner() {
  return <span className="auth-spinner" aria-hidden="true" />;
}

function PasswordStrength({ password }: { password: string }) {
  const score = getPasswordScore(password);
  const labels = ['Weak', 'Fair', 'Good', 'Strong'];
  const colors = ['#ef4444', '#f97316', '#eab308', '#22c55e'];
  return (
    <div className="pw-strength">
      <div className="pw-strength-bars">
        {[0, 1, 2, 3].map((i) => (
          <span
            key={i}
            className="pw-strength-bar"
            style={{ background: i <= score ? colors[score] : 'rgba(255,255,255,0.1)' }}
          />
        ))}
      </div>
      <span className="pw-strength-label" style={{ color: colors[score] }}>{labels[score]}</span>
    </div>
  );
}

function getPasswordScore(pwd: string): number {
  let s = 0;
  if (pwd.length >= 8) s++;
  if (/[A-Z]/.test(pwd) && /[a-z]/.test(pwd)) s++;
  if (/\d/.test(pwd)) s++;
  if (/[^A-Za-z0-9]/.test(pwd)) s++;
  return Math.min(s, 3) as 0 | 1 | 2 | 3;
}

function EyeIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function EyeOffIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94" />
      <path d="M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19" />
      <line x1="1" y1="1" x2="23" y2="23" />
    </svg>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const authStyles = `
.auth-page {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-base);
  padding: 24px 16px;
}

.auth-card {
  display: flex;
  width: 100%;
  max-width: 460px;
  min-height: auto;
  border-radius: 24px;
  overflow: hidden;
  box-shadow:
    0 0 0 1px rgba(0,212,255,0.08),
    0 32px 80px rgba(0,0,0,0.5),
    0 0 80px rgba(0,212,255,0.04);
}

/* ─── Left Panel ─────────────────────── */
.auth-left {
  flex: 1;
  display: flex;
  flex-direction: column;
  padding: 48px 40px;
  background: linear-gradient(145deg, #0a0e1a 0%, #0d1a2b 60%, #091520 100%);
  border-right: 1px solid rgba(0,212,255,0.08);
  position: relative;
  overflow: hidden;
}

.auth-left::before {
  content: '';
  position: absolute;
  top: -100px;
  left: -100px;
  width: 400px;
  height: 400px;
  background: radial-gradient(circle, rgba(0,212,255,0.08) 0%, transparent 70%);
  pointer-events: none;
}

.auth-brand {
  display: flex;
  align-items: center;
  gap: 10px;
}

.auth-logo-mark {
  font-size: 28px;
  color: var(--accent-primary);
  filter: drop-shadow(0 0 12px rgba(0,212,255,0.6));
}

.auth-logo-text {
  font-family: 'Audiowide', sans-serif;
  font-size: 20px;
  color: var(--text-primary);
  letter-spacing: 0.1em;
}

.auth-eyebrow {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.2em;
  color: var(--accent-primary);
  text-transform: uppercase;
  margin-top: 6px;
  opacity: 0.7;
}

.auth-left-content {
  margin-top: auto;
  padding: 32px 0;
}

.auth-headline {
  font-size: 36px;
  font-weight: 800;
  line-height: 1.15;
  color: var(--text-primary);
  margin-bottom: 12px;
}

.auth-subline {
  font-size: 14px;
  color: var(--text-secondary);
  line-height: 1.7;
  max-width: 260px;
}

.auth-left-switch {
  margin-top: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-secondary);
}

/* ─── Right Panel ────────────────────── */
.auth-right {
  flex: 1.1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 48px 40px;
  background: var(--bg-surface);
}

.auth-form-wrapper {
  width: 100%;
  max-width: 360px;
  animation: slideUp 0.3s ease;
}

@keyframes slideUp {
  from { opacity: 0; transform: translateY(12px); }
  to   { opacity: 1; transform: translateY(0); }
}

.auth-form-title {
  font-size: 22px;
  font-weight: 700;
  color: var(--text-primary);
  margin-bottom: 6px;
}

.auth-form-subtitle {
  font-size: 13px;
  color: var(--text-secondary);
  margin-bottom: 28px;
  line-height: 1.6;
}

.auth-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

/* ─── Fields ─────────────────────────── */
.auth-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.auth-label {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.1em;
  color: var(--text-secondary);
  text-transform: uppercase;
}

.auth-hint {
  font-size: 11px;
  color: var(--text-secondary);
  opacity: 0.7;
}

.password-wrapper {
  position: relative;
}

.password-wrapper .ccms-input {
  padding-right: 40px;
}

.pw-toggle {
  position: absolute;
  right: 10px;
  top: 50%;
  transform: translateY(-50%);
  background: none;
  border: none;
  color: var(--text-secondary);
  cursor: pointer;
  padding: 4px;
  display: flex;
  align-items: center;
  transition: color 0.2s;
}

.pw-toggle:hover { color: var(--text-primary); }

/* ─── Remember Me / Row ──────────────── */
.auth-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.remember-label {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
}

.remember-checkbox {
  width: 15px;
  height: 15px;
  accent-color: var(--accent-primary);
  cursor: pointer;
}

.forgot-link {
  font-size: 13px;
}

/* ─── Alerts ─────────────────────────── */
.auth-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 14px;
  border-radius: 8px;
  font-size: 13px;
  line-height: 1.5;
}

.auth-alert-error {
  background: rgba(239,68,68,0.12);
  border: 1px solid rgba(239,68,68,0.3);
  color: #fca5a5;
}

.auth-alert-success {
  background: rgba(34,197,94,0.12);
  border: 1px solid rgba(34,197,94,0.3);
  color: #86efac;
}

.auth-alert-icon {
  flex-shrink: 0;
  font-size: 14px;
  margin-top: 1px;
}

/* ─── Submit Button ──────────────────── */
.auth-submit {
  width: 100%;
  margin-top: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
}

/* ─── Spinner ────────────────────────── */
.auth-spinner {
  display: inline-block;
  width: 14px;
  height: 14px;
  border: 2px solid rgba(255,255,255,0.3);
  border-top-color: #fff;
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
  flex-shrink: 0;
}

@keyframes spin { to { transform: rotate(360deg); } }

/* ─── Divider ────────────────────────── */
.auth-divider {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 20px 0;
}

.auth-divider-line {
  flex: 1;
  height: 1px;
  background: var(--border-color);
}

.auth-divider-text {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.12em;
  color: var(--text-secondary);
  opacity: 0.6;
}

/* ─── Google Button ──────────────────── */
.auth-google-btn {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 10px 16px;
  border: 1px solid var(--border-color);
  border-radius: 10px;
  background: rgba(255,255,255,0.03);
  color: var(--text-primary);
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.2s, border-color 0.2s, transform 0.1s;
}

.auth-google-btn:hover:not(:disabled) {
  background: rgba(255,255,255,0.07);
  border-color: rgba(255,255,255,0.2);
  transform: translateY(-1px);
}

.auth-google-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* ─── Footer / Link ──────────────────── */
.auth-foot {
  text-align: center;
  margin-top: 20px;
  font-size: 13px;
  color: var(--text-secondary);
}

.auth-link-btn {
  background: none;
  border: none;
  color: var(--accent-primary);
  font-size: inherit;
  font-weight: 600;
  cursor: pointer;
  padding: 0;
  text-decoration: none;
  transition: opacity 0.2s;
}

.auth-link-btn:hover { opacity: 0.75; }

/* ─── Back button ────────────────────── */
.auth-back-btn {
  background: none;
  border: none;
  color: var(--text-secondary);
  font-size: 13px;
  cursor: pointer;
  padding: 0;
  margin-bottom: 20px;
  display: flex;
  align-items: center;
  gap: 4px;
  transition: color 0.2s;
}

.auth-back-btn:hover { color: var(--text-primary); }

/* ─── Password Strength ──────────────── */
.pw-strength {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}

.pw-strength-bars {
  display: flex;
  gap: 4px;
  flex: 1;
}

.pw-strength-bar {
  flex: 1;
  height: 3px;
  border-radius: 99px;
  transition: background 0.3s;
}

.pw-strength-label {
  font-size: 11px;
  font-weight: 600;
  min-width: 40px;
  text-align: right;
}

/* ─── Verify Email Box ───────────────── */
.auth-verify-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 16px;
  padding: 24px 0;
}

.auth-verify-icon {
  font-size: 48px;
  width: 72px;
  height: 72px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  background: rgba(0,212,255,0.1);
  border: 1px solid rgba(0,212,255,0.2);
}

.auth-verify-icon.pulse { animation: pulse 1.5s ease-in-out infinite; }
@keyframes pulse { 0%,100% { opacity:1; } 50% { opacity:0.5; } }

.auth-verify-icon.success-icon {
  background: rgba(34,197,94,0.1);
  border-color: rgba(34,197,94,0.3);
  color: #22c55e;
  font-size: 32px;
}

.auth-verify-icon.error-icon {
  background: rgba(239,68,68,0.1);
  border-color: rgba(239,68,68,0.3);
  color: #ef4444;
  font-size: 32px;
}

/* ─── Responsive ─────────────────────── */
@media (max-width: 700px) {
  .auth-card { flex-direction: column; border-radius: 18px; }
  .auth-left {
    padding: 28px 24px;
    flex-direction: row;
    align-items: center;
    gap: 16px;
    min-height: auto;
  }
  .auth-left-content, .auth-left-switch { display: none; }
  .auth-left::before { display: none; }
  .auth-right { padding: 32px 24px; }
  .auth-headline { font-size: 26px; }
}
`;

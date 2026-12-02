import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth, getRoleHomePath } from '../context/AuthContext';
import { dataService } from '../services';
import { apiErrorMessage } from '../services/http';
import { useLanguage } from '../context/LanguageContext';
import { useSystemSettings } from '../context/SystemSettingsContext';
import { validateEgyptianMobile, getOrCreateClientDeviceId } from '../utils/licenseToken';
import ccmsLogo from '../assets/ccms-logo.png';
import type { User } from '../types';

const REMEMBER_ME_KEY = 'ccms_remember_me';
const REMEMBERED_EMAIL_KEY = 'ccms_remembered_email';
const SLIDE_DURATION_MS = 4400;

// ─── View Types ──────────────────────────────────────────────────────────────
type View = 'login' | 'signup' | 'verify-otp' | 'forgot' | 'reset' | 'verify' | 'activate' | 'suspended';

interface AuthPageProps {
  forceView?: 'activate' | 'suspended';
}

interface ShowcaseSlide {
  id: string;
  eyebrowAr: string;
  eyebrowEn: string;
  titleAr: string;
  titleEn: string;
  descAr: string;
  descEn: string;
  icon: string;
  metrics: Array<{ labelAr: string; labelEn: string; value: string; accent: string }>;
}

// ─── Main Component ──────────────────────────────────────────────────────────
export default function AuthPage({ forceView }: AuthPageProps = {}) {
  const { setUser, activate, activateOffline, offlineEdition, machineId: ctxMachineId, publicConfig, refreshLicenseNow, openSubscribeModal } = useAuth();
  const { systemName, systemLogoUrl } = useSystemSettings();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { t, language } = useLanguage();
  const isAr = language === 'ar';
  const trialDays = publicConfig.commercial.trial_days || 2;
  const whatsappNumbers = publicConfig.commercial.whatsapp_numbers || [];

  const initialView = (searchParams.get('view') as View | null) ?? 'login';
  const urlToken = searchParams.get('token') ?? '';
  const oauthError = searchParams.get('error');

  const [view, setView] = useState<View>(forceView || initialView);
  const [activeSlide, setActiveSlide] = useState(0);
  const [slidePaused, setSlidePaused] = useState(false);

  const slides = useMemo<ShowcaseSlide[]>(
    () => [
      {
        id: 'control',
        eyebrowAr: 'تحكم لحظي ذكي',
        eyebrowEn: 'LIVE LOUNGE CONTROL',
        titleAr: 'أدِر صالتك بالكامل… من شاشة واحدة',
        titleEn: 'Run your entire lounge from one screen',
        descAr: 'أجهزة البلايستيشن والكمبيوتر، التايمر التلقائي، وحساب الوقت بدقة الثانية بدون أي أخطاء بشرية.',
        descEn: 'PlayStation & PC stations, automated timers, and per-second billing with zero manual mistakes.',
        icon: 'sports_esports',
        metrics: [
          { labelAr: 'PS5 — غرفة VIP', labelEn: 'PS5 — VIP Room', value: '01:42:18', accent: '#00C2FF' },
          { labelAr: 'إجمالي الجلسات', labelEn: 'Active Sessions', value: '18 / 20', accent: '#818CF8' },
        ],
      },
      {
        id: 'offline',
        eyebrowAr: 'استمرارية بلا توقف',
        eyebrowEn: 'OFFLINE-FIRST ENGINE',
        titleAr: 'شغلك لا يتوقف أبداً… حتى لو انقطع الإنترنت',
        titleEn: 'Zero downtime — even when internet drops',
        descAr: 'قاعدة بيانات محلية فائقة السرعة تحفظ فواتيرك ووردياتك وتزامنها تلقائياً للسحابة فور عودة الاتصال.',
        descEn: 'Ultra-fast local database keeps billing & shifts running smoothly and auto-syncs to the cloud.',
        icon: 'cloud_sync',
        metrics: [
          { labelAr: 'التشغيل المحلي', labelEn: 'Local Uptime', value: '100%', accent: '#00C2FF' },
          { labelAr: 'المزامنة السحابية', labelEn: 'Cloud Sync', value: 'تلقائي', accent: '#A78BFA' },
        ],
      },
      {
        id: 'cafe',
        eyebrowAr: 'كافيه ومطبخ متكامل',
        eyebrowEn: 'CAFÉ & KITCHEN SYNC',
        titleAr: 'طلبات الكافيه والمطبخ تصل في نفس اللحظة',
        titleEn: 'Café & kitchen orders synced in real time',
        descAr: 'الويتر يرسل الطلب من الموبايل، يظهر فوراً في شاشة المطبخ، ويُضاف تلقائياً على فاتورة الجهاز.',
        descEn: 'Waiters send orders from mobile, kitchen sees them instantly, and invoices update automatically.',
        icon: 'local_cafe',
        metrics: [
          { labelAr: 'شاشة المطبخ', labelEn: 'Kitchen Display', value: 'لحظي', accent: '#38BDF8' },
          { labelAr: 'تقارير الوردية', labelEn: 'Shift Reports', value: 'دقيقة 100%', accent: '#818CF8' },
        ],
      },
      {
        id: 'trial',
        eyebrowAr: 'ابدأ في أقل من دقيقة',
        eyebrowEn: 'START IN 60 SECONDS',
        titleAr: `تجربة مجانية ${trialDays} أيام… بدون بطاقة بنكية`,
        titleEn: `Free ${trialDays}-day trial — no credit card`,
        descAr: 'فعّل حسابك فوراً وجرّب النظام بالكامل على المتصفح، تطبيق Windows، وتطبيق Android مع دعم فني مباشر.',
        descEn: 'Verify your email and test the complete system across Web, Windows Desktop & Android.',
        icon: 'rocket_launch',
        metrics: [
          { labelAr: 'المنصات المدعومة', labelEn: 'Platforms', value: 'Web • Win • APK', accent: '#00C2FF' },
          { labelAr: 'تفعيل الحساب', labelEn: 'Setup Time', value: '< 60s', accent: '#A78BFA' },
        ],
      },
    ],
    [trialDays]
  );

  // Auto-rotate showcase slides smoothly
  useEffect(() => {
    if (slidePaused) return;
    const id = setInterval(() => {
      setActiveSlide((prev) => (prev + 1) % slides.length);
    }, SLIDE_DURATION_MS);
    return () => clearInterval(id);
  }, [slidePaused, slides.length]);

  useEffect(() => {
    if (forceView) {
      setView(forceView);
    }
  }, [forceView]);

  const passwordInputRef = useRef<HTMLInputElement>(null);
  const otpRefs = useRef<Array<HTMLInputElement | null>>([]);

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
  const [waMenuOpen, setWaMenuOpen] = useState(false);
  const [activationMode, setActivationMode] = useState<'cloud' | 'offline'>(() => (offlineEdition ? 'offline' : 'cloud'));
  const [offlineLicenseKey, setOfflineLicenseKey] = useState('');
  const [resolvedMachineId, setResolvedMachineId] = useState<string>(ctxMachineId || '');
  const [copiedMid, setCopiedMid] = useState(false);

  useEffect(() => {
    if (offlineEdition) setActivationMode('offline');
  }, [offlineEdition]);

  useEffect(() => {
    if (ctxMachineId) {
      setResolvedMachineId(ctxMachineId);
      return;
    }
    if (view !== 'activate') return;
    let cancelled = false;
    dataService
      .getMachineIdInfo()
      .then((info) => {
        if (!cancelled && info?.machineId) {
          setResolvedMachineId(info.machineId);
        }
      })
      .catch(() => {
        const electronApi = typeof window !== 'undefined' ? (window as any).electronAPI : null;
        if (electronApi?.getMachineId) {
          electronApi.getMachineId().then((id: string) => {
            if (!cancelled && id) setResolvedMachineId(id);
          }).catch(() => {});
        }
      });
    return () => {
      cancelled = true;
    };
  }, [view, ctxMachineId]);

  // UI state
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(oauthError ? 'Google sign-in failed. Please try again.' : null);
  const [success, setSuccess] = useState<string | null>(null);

  const phoneValidation = phone.trim().length > 0 ? validateEgyptianMobile(phone) : null;

  const buildWhatsAppLink = useCallback(
    (wa: string) => {
      const contextText =
        view === 'verify-otp'
          ? isAr
            ? `مرحباً، أحتاج مساعدة في تفعيل كود البريد الإلكتروني لتسجيل حساب CCMS (${email || ''})`
            : `Hello, I need help with the email verification code for my CCMS signup (${email || ''})`
          : view === 'signup'
            ? isAr
              ? `مرحباً، أحتاج مساعدة في إنشاء حساب جديد على نظام CCMS${cafeName ? ` (${cafeName})` : ''}`
              : `Hello, I need help creating a new CCMS account${cafeName ? ` (${cafeName})` : ''}`
            : isAr
              ? `مرحباً، أحتاج مساعدة في الدخول أو التسجيل على نظام CCMS`
              : `Hello, I need help signing in or registering on CCMS`;
      return `https://wa.me/${wa}?text=${encodeURIComponent(contextText)}`;
    },
    [view, isAr, email, cafeName]
  );

  const resetForm = useCallback(() => {
    setError(null);
    setSuccess(null);
  }, []);

  const switchView = useCallback(
    (next: View) => {
      resetForm();
      setView(next);
    },
    [resetForm]
  );

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setInterval(() => {
      setResendCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  useEffect(() => {
    if (view === 'login' && email.trim()) {
      const timer = setTimeout(() => {
        passwordInputRef.current?.focus();
      }, 60);
      return () => clearTimeout(timer);
    }
  }, [view]);

  useEffect(() => {
    if (view === 'verify-otp') {
      const timer = setTimeout(() => {
        otpRefs.current[0]?.focus();
      }, 80);
      return () => clearTimeout(timer);
    }
  }, [view]);

  useEffect(() => {
    const hash = window.location.hash;
    if (hash) {
      const params = new URLSearchParams(hash.slice(1));
      const type = params.get('type');
      const tokenHash = params.get('token_hash') ?? params.get('access_token') ?? '';

      if (type === 'recovery' && tokenHash) {
        setResetToken(tokenHash);
        setView('reset');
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
    if (!email.trim() || !password) {
      setError(isAr ? 'البريد الإلكتروني وكلمة المرور مطلوبان.' : 'Email and password are required.');
      return;
    }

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

  const handleOtpDigitChange = (index: number, rawVal: string) => {
    const digits = rawVal.replace(/\D/g, '');
    if (!digits) {
      const arr = otpCode.padEnd(6, ' ').split('');
      arr[index] = ' ';
      setOtpCode(arr.join('').replace(/\s+$/, ''));
      return;
    }
    if (digits.length > 1) {
      const next = digits.slice(0, 6);
      setOtpCode(next);
      const focusIdx = Math.min(next.length, 5);
      otpRefs.current[focusIdx]?.focus();
      return;
    }
    const arr = otpCode.padEnd(6, ' ').split('');
    arr[index] = digits[0];
    const joined = arr.join('').replace(/\s/g, '').slice(0, 6);
    setOtpCode(joined);
    if (index < 5) {
      otpRefs.current[index + 1]?.focus();
    }
  };

  const handleOtpKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      if (!otpCode[index] && index > 0) {
        otpRefs.current[index - 1]?.focus();
      } else {
        const arr = otpCode.split('');
        arr.splice(index, 1);
        setOtpCode(arr.join(''));
      }
    } else if (e.key === 'ArrowLeft' && index > 0) {
      otpRefs.current[index - 1]?.focus();
    } else if (e.key === 'ArrowRight' && index < 5) {
      otpRefs.current[index + 1]?.focus();
    }
  };

  // ─── Forgot / Reset / Verify / Activate ──────────────────────────────────
  const handleForgot = async (e: React.FormEvent) => {
    e.preventDefault();
    resetForm();
    if (!email.trim()) {
      setError(isAr ? 'يرجى إدخال البريد الإلكتروني.' : 'Please enter your email address.');
      return;
    }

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

  const handleReset = async (e: React.FormEvent) => {
    e.preventDefault();
    resetForm();
    if (!resetToken) {
      setError('Reset token is missing. Please use the link from your email.');
      return;
    }
    if (newPassword.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }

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

  const handleActivate = async (e: React.FormEvent) => {
    e.preventDefault();
    resetForm();

    if (activationMode === 'offline' || offlineEdition) {
      if (!offlineLicenseKey.trim()) {
        setError(isAr ? 'يرجى لصق كود الترخيص الأوفلاين الموقّع.' : 'Please paste your signed offline license key.');
        return;
      }
      if (!email.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
        setError(isAr ? 'يرجى إدخال بريد إلكتروني صحيح لحساب المدير.' : 'Please enter a valid Admin email.');
        return;
      }
      if (!password || password.length < 6) {
        setError(isAr ? 'كلمة مرور المدير يجب أن تكون 6 أحرف على الأقل.' : 'Admin password must be at least 6 characters.');
        return;
      }

      setLoading(true);
      try {
        await activateOffline({
          licenseKey: offlineLicenseKey.trim(),
          adminEmail: email.trim(),
          adminPassword: password,
          adminName: fullName.trim() || undefined,
          cafeName: cafeName.trim() || undefined,
        });
        setSuccess(isAr ? 'تم تفعيل النسخة الأوفلاين بنجاح مدى الحياة! جاري الدخول...' : 'Offline license activated! Redirecting...');
        setTimeout(() => {
          navigate('/dashboard', { replace: true });
        }, 1200);
      } catch (err) {
        setError(apiErrorMessage(err, isAr ? 'فشل التحقق من كود الترخيص الأوفلاين.' : 'Offline license verification failed.'));
      } finally {
        setLoading(false);
      }
      return;
    }

    if (!email.trim() || !password) {
      setError(isAr ? 'البريد الإلكتروني للمالك وكلمة المرور مطلوبان.' : 'Owner email and cloud password are required.');
      return;
    }

    setLoading(true);
    try {
      await activate(email.trim(), password);
      setSuccess(isAr ? 'تم تفعيل البرنامج بنجاح! جاري التوجيه...' : 'Application activated successfully! Redirecting...');
      setTimeout(() => {
        navigate('/dashboard', { replace: true });
      }, 1500);
    } catch (err) {
      setError(apiErrorMessage(err, isAr ? 'فشل التفعيل. تحقق من بياناتك والاتصال بالإنترنت.' : 'Activation failed. Check your cloud credentials and internet connection.'));
    } finally {
      setLoading(false);
    }
  };

  const primaryWa = whatsappNumbers[0];
  const displayLogo = systemLogoUrl || ccmsLogo;
  const displayBrand = systemName && systemName !== 'CCMS' ? systemName : 'CCMS';
  const currentSlide = slides[activeSlide];

  // ─── Render ───────────────────────────────────────────────────────────────
  return (
    <div className="auth-split-shell" dir={isAr ? 'rtl' : 'ltr'}>
      {/* ─── FORM PANEL ──────────────────────────────────────────────────── */}
      <main className="auth-form-pane">
        <div className="auth-form-inner">
          {/* Top Brand (Larger crisp logo) + Mode Switcher */}
          <header className="auth-top-bar">
            <div className="auth-brand-row">
              <div className="auth-brand-logo-frame">
                <img src={displayLogo} alt={displayBrand} className="auth-brand-logo" />
              </div>
              <div className="auth-brand-meta">
                <span className="auth-brand-name">{displayBrand}</span>
                <span className="auth-brand-tag">
                  {isAr ? 'نظام إدارة صالات الألعاب والكافيهات' : 'Cyber Café Management'}
                </span>
              </div>
            </div>

            {(view === 'login' || view === 'signup') && (
              <div className="auth-mode-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === 'login'}
                  className={`auth-mode-tab ${view === 'login' ? 'is-active' : ''}`}
                  onClick={() => switchView('login')}
                >
                  {isAr ? 'دخول' : 'Sign in'}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === 'signup'}
                  className={`auth-mode-tab ${view === 'signup' ? 'is-active' : ''}`}
                  onClick={() => switchView('signup')}
                >
                  {isAr ? 'حساب جديد' : 'Sign up'}
                </button>
              </div>
            )}
          </header>

          {/* Compact Animated Phrase Ticker on Mobile (< 960px) */}
          <div className="auth-mobile-spotlight" aria-live="polite">
            <div key={currentSlide.id} className="auth-mobile-slide-anim">
              <span className="material-symbols-outlined auth-mobile-slide-icon">
                {currentSlide.icon}
              </span>
              <div className="auth-mobile-slide-copy">
                <strong>{isAr ? currentSlide.titleAr : currentSlide.titleEn}</strong>
                <span>{isAr ? currentSlide.eyebrowAr : currentSlide.eyebrowEn}</span>
              </div>
            </div>
          </div>

          {/* ── Login View ── */}
          {view === 'login' && (
            <div className="auth-view-fade">
              <div className="auth-head-block">
                <h1 className="auth-main-title">{t('sign_in_title')}</h1>
                <p className="auth-main-subtitle">{t('sign_in_subtitle')}</p>
              </div>

              <form onSubmit={handleLogin} className="auth-form-grid" noValidate>
                <Field label={t('employee_email')}>
                  <input
                    id="auth-email"
                    type="email"
                    dir="ltr"
                    className="auth-input"
                    placeholder="you@cafe.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="username email"
                    autoFocus={!email}
                  />
                </Field>

                <Field label={t('password')}>
                  <div className="auth-pw-wrap">
                    <input
                      ref={passwordInputRef}
                      id="auth-password"
                      type={showPassword ? 'text' : 'password'}
                      className="auth-input auth-input-pw"
                      placeholder="••••••••"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      autoComplete="current-password"
                      autoFocus={!!email}
                    />
                    <button
                      type="button"
                      className="auth-pw-btn"
                      onClick={() => setShowPassword((v) => !v)}
                      tabIndex={-1}
                      aria-label="Toggle password visibility"
                    >
                      {showPassword ? <EyeOffIcon /> : <EyeIcon />}
                    </button>
                  </div>
                </Field>

                <div className="auth-inline-row">
                  <label className="auth-check-label">
                    <input
                      type="checkbox"
                      checked={rememberMe}
                      onChange={(e) => handleRememberMeChange(e.target.checked)}
                      className="auth-checkbox"
                    />
                    <span>{t('remember_me')}</span>
                  </label>
                  <button type="button" className="auth-text-link" onClick={() => switchView('forgot')}>
                    {isAr ? 'نسيت كلمة المرور؟' : 'Forgot password?'}
                  </button>
                </div>

                {error && <AlertBox type="error" message={error} />}
                {success && <AlertBox type="success" message={success} />}

                <button type="submit" className="auth-cta-btn" disabled={loading}>
                  {loading && <Spinner />}
                  <span>{t('sign_in')}</span>
                </button>
              </form>

              <div className="auth-divider">
                <span />
                <em>{isAr ? 'أو' : 'OR'}</em>
                <span />
              </div>

              <button
                type="button"
                className="auth-secondary-cta"
                onClick={() => switchView('signup')}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>rocket_launch</span>
                <span>
                  {isAr
                    ? `إنشاء حساب كافيه جديد — تجربة مجانية ${trialDays} أيام`
                    : `Create a new café account — ${trialDays}-day free trial`}
                </span>
              </button>

              <div className="auth-utility-links">
                <button type="button" className="auth-util-btn" onClick={() => switchView('activate')}>
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>vpn_key</span>
                  <span>{isAr ? 'تفعيل ترخيص على هذا الجهاز' : 'Activate license on this device'}</span>
                </button>
                <button type="button" className="auth-util-btn" onClick={() => navigate('/download')}>
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>download</span>
                  <span>{isAr ? 'تنزيل تطبيق سطح المكتب (Windows)' : 'Download Desktop App (Windows)'}</span>
                </button>
              </div>
            </div>
          )}

          {/* ── Sign Up View ── */}
          {view === 'signup' && (
            <div className="auth-view-fade">
              <div className="auth-head-block">
                <div className="auth-trial-pill">
                  <span className="auth-trial-dot" />
                  <span>
                    {isAr
                      ? `تجربة مجانية تلقائية لمدة ${trialDays} أيام — بدون بطاقة بنكية`
                      : `Free ${trialDays}-day trial — no credit card required`}
                  </span>
                </div>
                <h1 className="auth-main-title">
                  {isAr ? 'ابدأ إدارة صالتك باحترافية' : 'Café management made simple'}
                </h1>
                <p className="auth-main-subtitle">
                  {isAr
                    ? 'سجّل بيانات الكافيه في أقل من دقيقة واحصل على حسابك فوراً.'
                    : 'Register your lounge in under a minute and get started immediately.'}
                </p>
              </div>

              <form onSubmit={handleSignup} className="auth-form-grid" noValidate>
                <div className="auth-two-col">
                  <Field label={isAr ? 'الاسم الكامل' : 'Full Name'} required>
                    <input
                      id="auth-fullname"
                      type="text"
                      className="auth-input"
                      placeholder={isAr ? 'مثال: أحمد محمد' : 'Ahmed Mohamed'}
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      autoComplete="name"
                      autoFocus
                    />
                  </Field>

                  <Field label={isAr ? 'اسم الكافيه / الصالة' : 'Café / Lounge Name'} required>
                    <input
                      id="auth-cafename"
                      type="text"
                      className="auth-input"
                      placeholder={isAr ? 'مثال: سايبر الأبطال' : 'Champions Lounge'}
                      value={cafeName}
                      onChange={(e) => setCafeName(e.target.value)}
                    />
                  </Field>
                </div>

                <Field
                  label={isAr ? 'رقم الموبايل / واتساب (مصري)' : 'Mobile / WhatsApp (Egypt)'}
                  required
                  hint={
                    phoneValidation
                      ? phoneValidation.valid
                        ? (isAr ? `✓ رقم مصري صحيح (${phoneValidation.normalized})` : `✓ Valid Egyptian number (${phoneValidation.normalized})`)
                        : (isAr ? phoneValidation.errorAr : phoneValidation.errorEn)
                      : (isAr ? 'يبدأ بـ 010 أو 011 أو 012 أو 015 (11 رقم)' : 'Starts with 010, 011, 012, or 015 (11 digits)')
                  }
                  hintTone={phoneValidation ? (phoneValidation.valid ? 'ok' : 'err') : 'muted'}
                >
                  <input
                    id="auth-phone"
                    type="tel"
                    dir="ltr"
                    className="auth-input"
                    placeholder="01012345678"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    autoComplete="tel"
                  />
                </Field>

                <Field label={isAr ? 'البريد الإلكتروني' : 'Email address'} required>
                  <input
                    id="auth-signup-email"
                    type="email"
                    dir="ltr"
                    className="auth-input"
                    placeholder="you@cafe.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="email"
                  />
                </Field>

                <div className="auth-two-col">
                  <Field label={isAr ? 'كلمة المرور' : 'Create password'} required>
                    <div className="auth-pw-wrap">
                      <input
                        id="auth-signup-password"
                        type={showPassword ? 'text' : 'password'}
                        className="auth-input auth-input-pw"
                        placeholder="••••••••"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        autoComplete="new-password"
                      />
                      <button
                        type="button"
                        className="auth-pw-btn"
                        onClick={() => setShowPassword((v) => !v)}
                        tabIndex={-1}
                        aria-label="Toggle password visibility"
                      >
                        {showPassword ? <EyeOffIcon /> : <EyeIcon />}
                      </button>
                    </div>
                  </Field>

                  <Field label={isAr ? 'تأكيد كلمة المرور' : 'Confirm password'} required>
                    <input
                      id="auth-confirm-password"
                      type={showPassword ? 'text' : 'password'}
                      className="auth-input"
                      placeholder="••••••••"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      autoComplete="new-password"
                    />
                  </Field>
                </div>

                {password.length > 0 && <PasswordStrength password={password} isAr={isAr} />}

                {error && <AlertBox type="error" message={error} />}
                {success && <AlertBox type="success" message={success} />}

                <button type="submit" className="auth-cta-btn" disabled={loading}>
                  {loading && <Spinner />}
                  <span>{isAr ? 'إنشاء حسابك وإرسال كود التفعيل' : 'Create your account & verify'}</span>
                </button>
              </form>

              {/* Subtle Obsidian-Glass Inline WhatsApp Help Row (NO loud green box!) */}
              {primaryWa && (
                <div className="auth-wa-subtle-row">
                  <span className="auth-wa-subtle-copy">
                    {isAr ? 'تواجه صعوبة في التسجيل؟' : 'Need help registering?'}
                  </span>
                  <a
                    href={buildWhatsAppLink(primaryWa.wa)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="auth-wa-subtle-btn"
                  >
                    <WhatsAppSvg size={15} />
                    <span>{isAr ? 'مساعدة عبر واتساب' : 'WhatsApp Help'}</span>
                  </a>
                </div>
              )}

              <p className="auth-bottom-switch">
                {isAr ? 'لديك حساب بالفعل؟ ' : 'Already have an account? '}
                <button type="button" className="auth-text-link" onClick={() => switchView('login')}>
                  {isAr ? 'تسجيل الدخول' : 'Sign in'}
                </button>
              </p>
            </div>
          )}

          {/* ── Verify Signup OTP (Step 2) ── */}
          {view === 'verify-otp' && (
            <div className="auth-view-fade">
              <button type="button" className="auth-back-link" onClick={() => switchView('signup')}>
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                  {isAr ? 'arrow_forward' : 'arrow_back'}
                </span>
                <span>{isAr ? 'العودة لبيانات التسجيل' : 'Back to registration'}</span>
              </button>

              <div className="auth-step-indicator">
                <span className="auth-step done">
                  <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>check</span>
                  {isAr ? 'البيانات' : 'Details'}
                </span>
                <span className="auth-step-line" />
                <span className="auth-step active">
                  <span>2</span>
                  {isAr ? 'تفعيل البريد' : 'Verify Email'}
                </span>
              </div>

              <div className="auth-head-block">
                <h1 className="auth-main-title">
                  {isAr ? 'أدخل كود التفعيل' : 'Verify your email'}
                </h1>
                <p className="auth-main-subtitle">
                  {isAr ? 'أرسلنا كوداً مكوناً من 6 أرقام إلى ' : 'We sent a 6-digit verification code to '}
                  <strong dir="ltr" style={{ color: 'var(--text-primary)' }}>
                    {email || (isAr ? 'بريدك الإلكتروني' : 'your email')}
                  </strong>
                </p>
              </div>

              <form onSubmit={handleVerifySignupOtp} className="auth-form-grid" noValidate>
                {!email && (
                  <Field label={isAr ? 'البريد الإلكتروني' : 'Email'} required>
                    <input
                      type="email"
                      dir="ltr"
                      className="auth-input"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </Field>
                )}

                <div className="auth-field">
                  <label className="auth-label">
                    {isAr ? 'كود التفعيل (6 أرقام — صالح 10 دقائق)' : '6-digit code (valid for 10 min)'}
                  </label>
                  <div className="auth-otp-boxes" dir="ltr">
                    {[0, 1, 2, 3, 4, 5].map((i) => (
                      <input
                        key={i}
                        ref={(el) => {
                          otpRefs.current[i] = el;
                        }}
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        aria-label={`Digit ${i + 1}`}
                        className={`auth-otp-box ${otpCode[i] ? 'filled' : ''}`}
                        value={otpCode[i] || ''}
                        onChange={(e) => handleOtpDigitChange(i, e.target.value)}
                        onKeyDown={(e) => handleOtpKeyDown(i, e)}
                      />
                    ))}
                  </div>
                </div>

                {error && <AlertBox type="error" message={error} />}
                {success && <AlertBox type="success" message={success} />}

                <button
                  type="submit"
                  className="auth-cta-btn"
                  disabled={loading || otpCode.replace(/\D/g, '').length !== 6}
                >
                  {loading && <Spinner />}
                  <span>{isAr ? 'تأكيد الكود وبدء التجربة المجانية' : 'Verify & Start Free Trial'}</span>
                </button>
              </form>

              <div className="auth-otp-actions">
                <button
                  type="button"
                  className="auth-text-link"
                  disabled={loading || resendCooldown > 0}
                  onClick={handleResendOtp}
                  style={{ opacity: resendCooldown > 0 ? 0.55 : 1 }}
                >
                  {resendCooldown > 0
                    ? (isAr ? `إعادة إرسال الكود بعد ${resendCooldown} ثانية` : `Resend code in ${resendCooldown}s`)
                    : (isAr ? 'لم يصلك الكود؟ إعادة إرسال كود جديد' : "Didn't receive it? Resend code")}
                </button>

                {primaryWa && (
                  <a
                    href={buildWhatsAppLink(primaryWa.wa)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="auth-wa-subtle-btn"
                  >
                    <WhatsAppSvg size={15} />
                    <span>{isAr ? 'مشكلة في وصول الكود؟ تواصل واتساب' : 'Code not arriving? Chat on WhatsApp'}</span>
                  </a>
                )}
              </div>
            </div>
          )}

          {/* ── Forgot Password ── */}
          {view === 'forgot' && (
            <div className="auth-view-fade">
              <button type="button" className="auth-back-link" onClick={() => switchView('login')}>
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                  {isAr ? 'arrow_forward' : 'arrow_back'}
                </span>
                <span>{isAr ? 'العودة لتسجيل الدخول' : 'Back to sign in'}</span>
              </button>
              <div className="auth-head-block">
                <h1 className="auth-main-title">{isAr ? 'استعادة كلمة المرور' : 'Forgot your password?'}</h1>
                <p className="auth-main-subtitle">
                  {isAr
                    ? 'أدخل بريدك الإلكتروني وسنرسل لك رابطاً آمناً لإعادة تعيين كلمة المرور.'
                    : "Enter your email and we'll send you a secure link to reset your password."}
                </p>
              </div>

              <form onSubmit={handleForgot} className="auth-form-grid" noValidate>
                <Field label={isAr ? 'البريد الإلكتروني' : 'Email'} required>
                  <input
                    id="auth-forgot-email"
                    type="email"
                    dir="ltr"
                    className="auth-input"
                    placeholder="you@cafe.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="email"
                    autoFocus
                  />
                </Field>

                {error && <AlertBox type="error" message={error} />}
                {success && <AlertBox type="success" message={success} />}

                <button type="submit" className="auth-cta-btn" disabled={loading || !!success}>
                  {loading && <Spinner />}
                  <span>{isAr ? 'إرسال رابط الاستعادة' : 'Send Reset Link'}</span>
                </button>
              </form>
            </div>
          )}

          {/* ── Reset Password ── */}
          {view === 'reset' && (
            <div className="auth-view-fade">
              <div className="auth-head-block">
                <h1 className="auth-main-title">{isAr ? 'تعيين كلمة مرور جديدة' : 'Set a new password'}</h1>
                <p className="auth-main-subtitle">
                  {isAr ? 'أدخل كلمة المرور الجديدة لحسابك.' : 'Enter your new password below.'}
                </p>
              </div>

              <form onSubmit={handleReset} className="auth-form-grid" noValidate>
                <Field label={isAr ? 'كلمة المرور الجديدة' : 'New Password'} hint={isAr ? '8 أحرف على الأقل' : 'At least 8 characters.'} required>
                  <div className="auth-pw-wrap">
                    <input
                      id="auth-new-password"
                      type={showPassword ? 'text' : 'password'}
                      className="auth-input auth-input-pw"
                      placeholder="••••••••"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      autoComplete="new-password"
                      autoFocus
                    />
                    <button
                      type="button"
                      className="auth-pw-btn"
                      onClick={() => setShowPassword((v) => !v)}
                      tabIndex={-1}
                    >
                      {showPassword ? <EyeOffIcon /> : <EyeIcon />}
                    </button>
                  </div>
                  {newPassword.length > 0 && <PasswordStrength password={newPassword} isAr={isAr} />}
                </Field>

                {error && <AlertBox type="error" message={error} />}
                {success && <AlertBox type="success" message={success} />}

                <button type="submit" className="auth-cta-btn" disabled={loading || !!success}>
                  {loading && <Spinner />}
                  <span>{isAr ? 'تحديث كلمة المرور' : 'Update Password'}</span>
                </button>
              </form>
            </div>
          )}

          {/* ── Email Verification (Link callback) ── */}
          {view === 'verify' && (
            <div className="auth-state-box">
              {loading ? (
                <>
                  <div className="auth-state-circle info">
                    <span className="material-symbols-outlined" style={{ fontSize: '30px' }}>mail</span>
                  </div>
                  <h2 className="auth-main-title">{isAr ? 'جاري تفعيل البريد...' : 'Verifying your email…'}</h2>
                  <Spinner />
                </>
              ) : success ? (
                <>
                  <div className="auth-state-circle ok">
                    <span className="material-symbols-outlined" style={{ fontSize: '30px' }}>check</span>
                  </div>
                  <h2 className="auth-main-title">{isAr ? 'تم التفعيل بنجاح!' : 'Email Verified!'}</h2>
                  <p className="auth-main-subtitle">{success}</p>
                </>
              ) : (
                <>
                  <div className="auth-state-circle err">
                    <span className="material-symbols-outlined" style={{ fontSize: '30px' }}>close</span>
                  </div>
                  <h2 className="auth-main-title">{isAr ? 'فشل التفعيل' : 'Verification Failed'}</h2>
                  {error && <AlertBox type="error" message={error} />}
                  <button className="auth-cta-btn" onClick={() => switchView('login')}>
                    {isAr ? 'العودة لتسجيل الدخول' : 'Back to sign in'}
                  </button>
                </>
              )}
            </div>
          )}

          {/* ── License Activation (Cloud or 100% Air-Gapped Offline Ed25519) ── */}
          {view === 'activate' && (
            <div className="auth-view-fade">
              {!forceView && (
                <button type="button" className="auth-back-link" onClick={() => switchView('login')}>
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                    {isAr ? 'arrow_forward' : 'arrow_back'}
                  </span>
                  <span>{isAr ? 'العودة لتسجيل الدخول' : 'Back to sign in'}</span>
                </button>
              )}

              <div className="auth-head-block">
                <h1 className="auth-main-title">
                  {activationMode === 'offline' || offlineEdition
                    ? (isAr ? 'تفعيل النسخة الأوفلاين (بدون إنترنت)' : 'Offline License Activation')
                    : (isAr ? 'تفعيل ترخيص السايبر (CCMS)' : 'Activate CCMS License')}
                </h1>
                <p className="auth-main-subtitle">
                  {activationMode === 'offline' || offlineEdition
                    ? (isAr
                        ? 'أرسل بصمة الجهاز (Machine ID) للدعم للحصول على كود التفعيل الموقّع مدى الحياة، ثم الصقه بالأسفل.'
                        : 'Send your Hardware Machine ID to support to receive your signed Lifetime license key, then paste it below.')
                    : (isAr
                        ? 'أدخل البريد الإلكتروني للمالك وكلمة المرور السحابية لربط وتفعيل هذا الجهاز.'
                        : 'Enter your cloud owner credentials to link and activate this device.')}
                </p>
              </div>

              {!offlineEdition && (
                <div style={{ display: 'flex', gap: '8px', marginBottom: '16px' }}>
                  <button
                    type="button"
                    onClick={() => { resetForm(); setActivationMode('cloud'); }}
                    style={{
                      flex: 1,
                      padding: '10px 12px',
                      borderRadius: '10px',
                      fontSize: '12.5px',
                      fontWeight: 600,
                      cursor: 'pointer',
                      border: activationMode === 'cloud' ? '1.5px solid #00C2FF' : '1px solid rgba(255,255,255,0.12)',
                      background: activationMode === 'cloud' ? 'rgba(0,194,255,0.12)' : 'rgba(255,255,255,0.03)',
                      color: '#fff',
                    }}
                  >
                    {isAr ? 'تفعيل بحساب سحابي' : 'Cloud Account'}
                  </button>
                  <button
                    type="button"
                    onClick={() => { resetForm(); setActivationMode('offline'); }}
                    style={{
                      flex: 1,
                      padding: '10px 12px',
                      borderRadius: '10px',
                      fontSize: '12.5px',
                      fontWeight: 600,
                      cursor: 'pointer',
                      border: activationMode === 'offline' ? '1.5px solid #22c55e' : '1px solid rgba(255,255,255,0.12)',
                      background: activationMode === 'offline' ? 'rgba(34,197,94,0.12)' : 'rgba(255,255,255,0.03)',
                      color: '#fff',
                    }}
                  >
                    {isAr ? 'تفعيل أوفلاين بكود ترخيص' : 'Offline License Key'}
                  </button>
                </div>
              )}

              {activationMode === 'offline' || offlineEdition ? (
                <form onSubmit={handleActivate} className="auth-form-grid" noValidate>
                  {/* Hardware Machine ID Box */}
                  <div
                    style={{
                      padding: '12px 14px',
                      borderRadius: '12px',
                      background: 'rgba(0, 194, 255, 0.08)',
                      border: '1px solid rgba(0, 194, 255, 0.28)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '10px',
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: '11.5px', color: '#94a3b8', marginBottom: '3px' }}>
                        {isAr ? 'بصمة هذا الجهاز (Machine ID):' : 'Hardware Machine ID:'}
                      </div>
                      <div
                        dir="ltr"
                        style={{
                          fontFamily: 'JetBrains Mono, monospace',
                          fontSize: '14px',
                          fontWeight: 700,
                          color: '#38bdf8',
                          letterSpacing: '0.04em',
                          wordBreak: 'break-all',
                        }}
                      >
                        {resolvedMachineId || '...'}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        if (!resolvedMachineId) return;
                        navigator.clipboard?.writeText(resolvedMachineId).catch(() => {});
                        setCopiedMid(true);
                        setTimeout(() => setCopiedMid(false), 2000);
                      }}
                      style={{
                        padding: '7px 12px',
                        borderRadius: '8px',
                        fontSize: '12px',
                        fontWeight: 600,
                        cursor: 'pointer',
                        background: 'rgba(0,194,255,0.18)',
                        color: '#fff',
                        border: '1px solid rgba(0,194,255,0.4)',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {copiedMid ? (isAr ? '✓ تم النسخ' : '✓ Copied') : (isAr ? 'نسخ' : 'Copy')}
                    </button>
                  </div>

                  <Field label={isAr ? 'كود الترخيص الموقّع (CCMS2-...)' : 'Signed Offline License Key (CCMS2-...)'} required>
                    <textarea
                      id="auth-offline-license-key"
                      dir="ltr"
                      rows={2}
                      className="auth-input"
                      style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: '12px', paddingTop: '10px', resize: 'vertical' }}
                      placeholder="CCMS2-..."
                      value={offlineLicenseKey}
                      onChange={(e) => setOfflineLicenseKey(e.target.value)}
                      autoFocus
                    />
                  </Field>

                  <Field label={isAr ? 'اسم الكافيه / السايبر (اختياري)' : 'Café / Lounge Name (optional)'}>
                    <input
                      id="auth-offline-cafe"
                      type="text"
                      className="auth-input"
                      placeholder={isAr ? 'مثال: كافيه الأهرام' : 'e.g. Al-Ahram Lounge'}
                      value={cafeName}
                      onChange={(e) => setCafeName(e.target.value)}
                    />
                  </Field>

                  <Field label={isAr ? 'اسم المدير' : 'Admin Full Name'}>
                    <input
                      id="auth-offline-admin-name"
                      type="text"
                      className="auth-input"
                      placeholder={isAr ? 'المدير' : 'Owner / Admin'}
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                    />
                  </Field>

                  <Field label={isAr ? 'البريد الإلكتروني لتسجيل دخول المدير' : 'Admin Login Email'} required>
                    <input
                      id="auth-activate-email"
                      type="email"
                      dir="ltr"
                      className="auth-input"
                      placeholder="admin@cafe.local"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      autoComplete="email"
                    />
                  </Field>

                  <Field label={isAr ? 'كلمة مرور المدير (محلية)' : 'Admin Password (Local)'} required>
                    <div className="auth-pw-wrap">
                      <input
                        id="auth-activate-password"
                        type={showPassword ? 'text' : 'password'}
                        className="auth-input auth-input-pw"
                        placeholder="••••••••"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        autoComplete="new-password"
                      />
                      <button
                        type="button"
                        className="auth-pw-btn"
                        onClick={() => setShowPassword((v) => !v)}
                        tabIndex={-1}
                      >
                        {showPassword ? <EyeOffIcon /> : <EyeIcon />}
                      </button>
                    </div>
                  </Field>

                  {error && <AlertBox type="error" message={error} />}
                  {success && <AlertBox type="success" message={success} />}

                  <button type="submit" className="auth-cta-btn" disabled={loading}>
                    {loading && <Spinner />}
                    <span>{isAr ? 'تفعيل النسخة أوفلاين وإنشاء حساب المدير' : 'Activate Offline License'}</span>
                  </button>
                </form>
              ) : (
                <form onSubmit={handleActivate} className="auth-form-grid" noValidate>
                  <Field label={isAr ? 'البريد الإلكتروني للمالك' : 'Owner Email'} required>
                    <input
                      id="auth-activate-email"
                      type="email"
                      dir="ltr"
                      className="auth-input"
                      placeholder="owner@cafe.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      autoComplete="email"
                      autoFocus
                    />
                  </Field>

                  <Field label={isAr ? 'كلمة المرور السحابية' : 'Cloud Password'} required>
                    <div className="auth-pw-wrap">
                      <input
                        id="auth-activate-password"
                        type={showPassword ? 'text' : 'password'}
                        className="auth-input auth-input-pw"
                        placeholder="••••••••"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        autoComplete="current-password"
                      />
                      <button
                        type="button"
                        className="auth-pw-btn"
                        onClick={() => setShowPassword((v) => !v)}
                        tabIndex={-1}
                      >
                        {showPassword ? <EyeOffIcon /> : <EyeIcon />}
                      </button>
                    </div>
                  </Field>

                  {error && <AlertBox type="error" message={error} />}
                  {success && <AlertBox type="success" message={success} />}

                  <button type="submit" className="auth-cta-btn" disabled={loading}>
                    {loading && <Spinner />}
                    <span>{isAr ? 'تفعيل وتأكيد الجهاز' : 'Activate Software'}</span>
                  </button>
                </form>
              )}
            </div>
          )}

          {/* ── License Suspended / Blocked ── */}
          {view === 'suspended' && (
            <div className="auth-state-box">
              <div className="auth-state-circle err">
                <span className="material-symbols-outlined" style={{ fontSize: '32px' }}>block</span>
              </div>
              <h2 className="auth-main-title" style={{ color: '#f87171' }}>
                {isAr ? 'تم إيقاف الحساب / الاشتراك' : 'Account / Subscription Suspended'}
              </h2>
              <p className="auth-main-subtitle" style={{ textAlign: 'center' }}>
                {isAr
                  ? 'اشتراك هذا المكان موقوف أو منتهي حالياً. تواصل مع فريق الدعم عبر واتساب لإعادة التفعيل فوراً.'
                  : 'Your subscription is currently suspended or blocked. Contact CCMS support on WhatsApp to renew.'}
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', width: '100%' }}>
                {whatsappNumbers.map((w, idx) => (
                  <a
                    key={idx}
                    href={buildWhatsAppLink(w.wa)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="auth-wa-block-btn"
                  >
                    <WhatsAppSvg size={18} />
                    <span>{isAr ? `${w.label} — ${w.phone}` : `${w.label_en || 'WhatsApp'} — ${w.phone}`}</span>
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>
      </main>

      {/* ─── CREATIVE ANIMATED SHOWCASE SIDE (Pure Obsidian • Electric Cyan • Royal Indigo) ── */}
      <aside
        className="auth-showcase-pane"
        onMouseEnter={() => setSlidePaused(true)}
        onMouseLeave={() => setSlidePaused(false)}
      >
        {/* Subtle Architectural Cyber-Grid */}
        <div className="auth-grid-bg" aria-hidden="true" />

        {/* Ambient Floating Light Orbs (Cyan & Indigo ONLY — zero green) */}
        <div className="auth-orb auth-orb-cyan" aria-hidden="true" />
        <div className="auth-orb auth-orb-indigo" aria-hidden="true" />

        {/* Animated Circuit Lines with Traveling Light Signals */}
        <svg className="auth-showcase-lines" viewBox="0 0 640 900" fill="none" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id="ccmsLineCyan" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#00C2FF" stopOpacity="0.12" />
              <stop offset="50%" stopColor="#00C2FF" stopOpacity="0.55" />
              <stop offset="100%" stopColor="#6366F1" stopOpacity="0.15" />
            </linearGradient>
            <linearGradient id="ccmsPulse" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#00C2FF" stopOpacity="0" />
              <stop offset="50%" stopColor="#38BDF8" stopOpacity="1" />
              <stop offset="100%" stopColor="#818CF8" stopOpacity="0" />
            </linearGradient>
          </defs>

          {/* Upper geometric circuit */}
          <path
            d="M 640 120 L 500 120 Q 456 120 456 164 L 456 355 Q 456 399 412 399 L 330 399"
            stroke="url(#ccmsLineCyan)"
            strokeWidth="1.4"
          />
          <path
            className="auth-signal-travel"
            d="M 640 120 L 500 120 Q 456 120 456 164 L 456 355 Q 456 399 412 399 L 330 399"
            stroke="url(#ccmsPulse)"
            strokeWidth="2.4"
            strokeLinecap="round"
          />

          {/* Lower geometric circuit */}
          <path
            d="M 210 580 L 144 580 Q 100 580 100 624 L 100 900"
            stroke="url(#ccmsLineCyan)"
            strokeWidth="1.4"
          />
          <path
            className="auth-signal-travel delay"
            d="M 210 580 L 144 580 Q 100 580 100 624 L 100 900"
            stroke="url(#ccmsPulse)"
            strokeWidth="2.4"
            strokeLinecap="round"
          />

          {/* Animated Sparkle Stars (Cyan & Violet) */}
          <g className="auth-sparkle-float">
            <path
              d="M 456 226 L 462 246 L 482 252 L 462 258 L 456 278 L 450 258 L 430 252 L 450 246 Z"
              fill="#070B14"
              stroke="#00C2FF"
              strokeWidth="1.5"
            />
          </g>
          <g className="auth-sparkle-float delay">
            <path
              d="M 100 706 L 106 724 L 124 730 L 106 736 L 100 754 L 94 736 L 76 730 L 94 724 Z"
              fill="#070B14"
              stroke="#818CF8"
              strokeWidth="1.5"
            />
          </g>
        </svg>

        <div className="auth-showcase-stage">
          {/* HERO BIG LOGO with Orbital Halo */}
          <div className="auth-hero-emblem">
            <div className="auth-emblem-ring outer" />
            <div className="auth-emblem-ring inner" />
            <div className="auth-emblem-core">
              <img src={ccmsLogo} alt="CCMS" className="auth-emblem-img" />
            </div>
          </div>

          <div className="auth-hero-brand-line">
            <span className="auth-hero-wordmark">CCMS</span>
            <span className="auth-hero-sep">•</span>
            <span className="auth-hero-sub">NEXT-GEN CYBER CAFÉ OS</span>
          </div>

          {/* ANIMATED ROTATING SPOTLIGHT CARD (Fade-out & Slide-in Phrases) */}
          <div className="auth-spotlight-card">
            <div key={currentSlide.id} className="auth-slide-stage">
              <div className="auth-slide-eyebrow-row">
                <span className="auth-slide-icon-box">
                  <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>
                    {currentSlide.icon}
                  </span>
                </span>
                <span className="auth-slide-eyebrow">
                  {isAr ? currentSlide.eyebrowAr : currentSlide.eyebrowEn}
                </span>
              </div>

              <h2 className="auth-slide-title">
                {isAr ? currentSlide.titleAr : currentSlide.titleEn}
              </h2>

              <p className="auth-slide-desc">
                {isAr ? currentSlide.descAr : currentSlide.descEn}
              </p>

              {/* Mini Live Telemetry Pills */}
              <div className="auth-slide-metrics">
                {currentSlide.metrics.map((m, idx) => (
                  <div key={idx} className="auth-metric-chip">
                    <span className="auth-metric-dot" style={{ background: m.accent, boxShadow: `0 0 10px ${m.accent}` }} />
                    <div className="auth-metric-text">
                      <span className="auth-metric-label">{isAr ? m.labelAr : m.labelEn}</span>
                      <strong className="auth-metric-val" style={{ color: m.accent }} dir="ltr">
                        {m.value}
                      </strong>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Interactive Animated Progress Bars */}
            <div className="auth-slide-bars" role="tablist" aria-label="Feature highlights">
              {slides.map((s, idx) => {
                const isActive = idx === activeSlide;
                return (
                  <button
                    key={s.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    aria-label={isAr ? s.eyebrowAr : s.eyebrowEn}
                    onClick={() => setActiveSlide(idx)}
                    className={`auth-slide-bar-track ${isActive ? 'is-active' : ''}`}
                  >
                    <span
                      key={isActive ? `fill-${activeSlide}-${slidePaused}` : `idle-${idx}`}
                      className={`auth-slide-bar-fill ${isActive ? (slidePaused ? 'paused' : 'running') : ''}`}
                    />
                  </button>
                );
              })}
            </div>
          </div>

          {/* Sleek Bottom Trust Counters */}
          <div className="auth-bottom-badges">
            <div className="auth-mini-stat">
              <span className="material-symbols-outlined">offline_bolt</span>
              <span>{isAr ? 'أوفلاين 100%' : '100% Offline'}</span>
            </div>
            <div className="auth-mini-stat">
              <span className="material-symbols-outlined">verified_user</span>
              <span>{isAr ? 'حماية سحابية' : 'Cloud Secured'}</span>
            </div>
            <div className="auth-mini-stat">
              <span className="material-symbols-outlined">devices</span>
              <span>{isAr ? 'ويندوز وموبايل' : 'Win & Mobile'}</span>
            </div>
          </div>
        </div>
      </aside>

      {/* ─── SLEEK DARK-GLASS WHATSAPP SUPPORT WIDGET (Tasteful icon, NO neon green blob) ─── */}
      {whatsappNumbers.length > 0 && (
        <div className="auth-wa-fab-wrap">
          {waMenuOpen && (
            <div className="auth-wa-popover" role="dialog" aria-label="WhatsApp Support">
              <div className="auth-wa-pop-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span className="auth-wa-icon-dot">
                    <WhatsAppSvg size={15} />
                  </span>
                  <strong>{isAr ? 'تحتاج مساعدة في التسجيل؟' : 'Need help signing up?'}</strong>
                </div>
                <button
                  type="button"
                  onClick={() => setWaMenuOpen(false)}
                  className="auth-wa-pop-close"
                  aria-label="Close"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>close</span>
                </button>
              </div>
              <p className="auth-wa-pop-sub">
                {isAr
                  ? 'فريق الدعم الفني جاهز لمساعدتك فوراً في إنشاء وتفعيل حسابك عبر واتساب:'
                  : 'Our support team is ready to help you register and activate your account on WhatsApp:'}
              </p>
              <div className="auth-wa-pop-list">
                {whatsappNumbers.map((w, idx) => (
                  <a
                    key={idx}
                    href={buildWhatsAppLink(w.wa)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="auth-wa-pop-item"
                  >
                    <div>
                      <div className="auth-wa-pop-label">{isAr ? w.label : (w.label_en || w.label)}</div>
                      <div className="auth-wa-pop-phone" dir="ltr">{w.phone}</div>
                    </div>
                    <span className="auth-wa-pop-go">
                      <WhatsAppSvg size={15} />
                      <span>{isAr ? 'راسلنا' : 'Chat'}</span>
                    </span>
                  </a>
                ))}
              </div>
            </div>
          )}

          {whatsappNumbers.length === 1 ? (
            <a
              href={buildWhatsAppLink(whatsappNumbers[0].wa)}
              target="_blank"
              rel="noopener noreferrer"
              className="auth-wa-fab"
              title={isAr ? 'دعم واتساب للمساعدة في التسجيل' : 'WhatsApp Support'}
            >
              <span className="auth-wa-fab-badge">
                <WhatsAppSvg size={19} />
              </span>
              <span className="auth-wa-fab-label">{isAr ? 'مساعدة واتساب' : 'WhatsApp Help'}</span>
            </a>
          ) : (
            <button
              type="button"
              onClick={() => setWaMenuOpen((o) => !o)}
              className="auth-wa-fab"
              aria-expanded={waMenuOpen}
              title={isAr ? 'دعم واتساب للمساعدة في التسجيل' : 'WhatsApp Support'}
            >
              <span className="auth-wa-fab-badge">
                <WhatsAppSvg size={19} />
              </span>
              <span className="auth-wa-fab-label">{isAr ? 'مساعدة واتساب' : 'WhatsApp Help'}</span>
            </button>
          )}
        </div>
      )}

      <style>{authStyles}</style>
    </div>
  );
}

// ─── Sub-Components ───────────────────────────────────────────────────────────

function Field({
  label,
  hint,
  hintTone = 'muted',
  required = false,
  children,
}: {
  label: string;
  hint?: string;
  hintTone?: 'muted' | 'ok' | 'err';
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="auth-field">
      <label className="auth-label">
        <span>{label}</span>
        {required && <span className="auth-req">*</span>}
      </label>
      {children}
      {hint && <span className={`auth-hint tone-${hintTone}`}>{hint}</span>}
    </div>
  );
}

function AlertBox({ type, message }: { type: 'error' | 'success'; message: string }) {
  return (
    <div className={`auth-alert auth-alert-${type}`} role="alert">
      <span className="material-symbols-outlined" style={{ fontSize: '18px', flexShrink: 0, marginTop: '1px' }}>
        {type === 'error' ? 'error' : 'check_circle'}
      </span>
      <span>{message}</span>
    </div>
  );
}

function Spinner() {
  return <span className="auth-spinner" aria-hidden="true" />;
}

function PasswordStrength({ password, isAr }: { password: string; isAr: boolean }) {
  const score = getPasswordScore(password);
  const labels = isAr ? ['ضعيفة', 'متوسطة', 'جيدة', 'قوية'] : ['Weak', 'Fair', 'Good', 'Strong'];
  const colors = ['#ef4444', '#f97316', '#38bdf8', '#00C2FF'];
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
      <span className="pw-strength-label" style={{ color: colors[score] }}>
        {labels[score]}
      </span>
    </div>
  );
}

function getPasswordScore(pwd: string): number {
  let s = 0;
  if (pwd.length >= 8) s++;
  if (/[A-Z]/.test(pwd) && /[a-z]/.test(pwd)) s++;
  if (/\d/.test(pwd)) s++;
  if (/[^A-Za-z0-9]/.test(pwd)) s++;
  return Math.min(s, 3);
}

function WhatsAppSvg({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12.031 2C6.504 2 2.008 6.494 2.008 12.018c0 1.766.461 3.49 1.337 5.011L2 22l5.106-1.339a9.978 9.978 0 004.925 1.298h.004c5.524 0 10.02-4.494 10.02-10.018C22.055 6.494 17.558 2 12.031 2zm5.847 14.165c-.246.692-1.434 1.325-1.978 1.404-.507.074-1.15.106-1.857-.117-.429-.136-.98-.317-1.685-.622-2.966-1.281-4.904-4.274-5.052-4.471-.148-.197-1.206-1.605-1.206-3.062 0-1.456.762-2.172 1.033-2.468.271-.296.591-.37.788-.37.197 0 .394.002.567.01.182.009.426-.069.666.508.246.592.838 2.049.912 2.197.074.148.123.32.025.518-.099.197-.148.32-.296.493-.148.172-.311.385-.444.517-.148.148-.302.309-.13.605.172.296.767 1.266 1.648 2.05 1.132 1.008 2.087 1.321 2.383 1.469.296.148.468.123.641-.074.172-.197.739-.863.936-1.159.197-.296.394-.246.665-.148.271.099 1.724.813 2.02.961.296.148.493.222.567.345.074.123.074.714-.172 1.406z" />
    </svg>
  );
}

function EyeIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function EyeOffIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94" />
      <path d="M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19" />
      <line x1="1" y1="1" x2="23" y2="23" />
    </svg>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const authStyles = `
.auth-split-shell {
  min-height: 100vh;
  display: grid;
  grid-template-columns: minmax(0, 1.04fr) minmax(0, 0.96fr);
  background: #080A0F;
  color: var(--text-primary);
  position: relative;
}

/* ─── Form Side ───────────────────────────────────────────── */
.auth-form-pane {
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  padding: 28px 24px 86px;
  background: var(--bg-surface);
  border-inline-end: 1px solid rgba(255, 255, 255, 0.07);
}

.auth-form-inner {
  width: 100%;
  max-width: 472px;
}

.auth-top-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 24px;
}

.auth-brand-row {
  display: flex;
  align-items: center;
  gap: 13px;
}

.auth-brand-logo-frame {
  width: 54px;
  height: 54px;
  border-radius: 15px;
  background: linear-gradient(145deg, #0b1220 0%, #070a10 100%);
  border: 1px solid rgba(0, 194, 255, 0.35);
  padding: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow:
    0 0 24px rgba(0, 194, 255, 0.2),
    inset 0 1px 0 rgba(255, 255, 255, 0.08);
  flex-shrink: 0;
}

.auth-brand-logo {
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.auth-brand-meta {
  display: flex;
  flex-direction: column;
  line-height: 1.3;
}

.auth-brand-name {
  font-size: 20px;
  font-weight: 800;
  color: var(--text-primary);
  letter-spacing: 0.05em;
}

.auth-brand-tag {
  font-size: 11.5px;
  color: var(--text-secondary);
}

.auth-mode-tabs {
  display: inline-flex;
  padding: 3px;
  border-radius: 11px;
  background: var(--bg-base);
  border: 1px solid var(--border-default);
}

.auth-mode-tab {
  padding: 7px 14px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 700;
  color: var(--text-secondary);
  transition: all 0.2s ease;
}

.auth-mode-tab:hover {
  color: var(--text-primary);
}

.auth-mode-tab.is-active {
  background: linear-gradient(135deg, #0077e6 0%, #005bb5 100%);
  color: #ffffff;
  box-shadow: 0 2px 12px rgba(0, 102, 204, 0.4);
}

/* Mobile Compact Spotlight */
.auth-mobile-spotlight {
  display: none;
}

.auth-view-fade {
  animation: authFadeIn 0.28s ease-out both;
}

@keyframes authFadeIn {
  from { opacity: 0; transform: translateY(8px); }
  to   { opacity: 1; transform: translateY(0); }
}

.auth-head-block {
  margin-bottom: 20px;
}

.auth-trial-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 13px;
  border-radius: 999px;
  background: rgba(0, 194, 255, 0.1);
  border: 1px solid rgba(0, 194, 255, 0.3);
  color: #7dd3fc;
  font-size: 12px;
  font-weight: 600;
  margin-bottom: 12px;
}

.auth-trial-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #00C2FF;
  box-shadow: 0 0 10px #00C2FF;
  animation: ccmsDotPulse 2s ease-in-out infinite;
}

@keyframes ccmsDotPulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.8); }
}

.auth-main-title {
  font-size: 26px;
  font-weight: 800;
  line-height: 1.25;
  color: var(--text-primary);
  margin-bottom: 6px;
}

.auth-main-subtitle {
  font-size: 13.5px;
  color: var(--text-secondary);
  line-height: 1.65;
}

.auth-form-grid {
  display: flex;
  flex-direction: column;
  gap: 13px;
}

.auth-two-col {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.auth-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.auth-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.auth-req {
  color: #f87171;
  font-weight: 700;
}

.auth-input {
  width: 100%;
  min-height: 44px;
  padding: 10px 14px;
  border-radius: 11px;
  background: var(--bg-input);
  border: 1px solid var(--border-default);
  color: var(--text-primary);
  font-size: 14px;
  transition: border-color 0.2s, box-shadow 0.2s;
}

.auth-input:focus {
  outline: none;
  border-color: var(--accent-cyan);
  box-shadow: 0 0 0 3px rgba(0, 194, 255, 0.16);
}

.auth-pw-wrap { position: relative; }
.auth-input-pw { padding-inline-end: 42px; }

.auth-pw-btn {
  position: absolute;
  inset-inline-end: 10px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--text-muted);
  padding: 6px;
  display: inline-flex;
  align-items: center;
  border-radius: 6px;
  transition: color 0.15s;
}
.auth-pw-btn:hover { color: var(--text-primary); }

.auth-hint { font-size: 11.5px; line-height: 1.4; }
.auth-hint.tone-muted { color: var(--text-muted); }
.auth-hint.tone-ok { color: #38bdf8; font-weight: 600; }
.auth-hint.tone-err { color: #f87171; font-weight: 600; }

.auth-inline-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 2px;
}

.auth-check-label {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
}

.auth-checkbox {
  width: 16px;
  height: 16px;
  accent-color: var(--accent-cyan);
  cursor: pointer;
}

.auth-cta-btn {
  width: 100%;
  min-height: 46px;
  margin-top: 4px;
  padding: 12px 18px;
  border-radius: 12px;
  background: linear-gradient(135deg, #0088ff 0%, #0055cc 60%, #4f46e5 100%);
  color: #ffffff;
  font-size: 14.5px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  box-shadow: 0 8px 26px rgba(0, 118, 255, 0.32);
  transition: transform 0.15s, box-shadow 0.2s, filter 0.2s;
}

.auth-cta-btn:hover:not(:disabled) {
  filter: brightness(1.08);
  box-shadow: 0 10px 32px rgba(0, 194, 255, 0.36);
  transform: translateY(-1px);
}

.auth-cta-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
  transform: none;
}

.auth-divider {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 18px 0 14px;
}
.auth-divider span { flex: 1; height: 1px; background: var(--border-default); }
.auth-divider em { font-style: normal; font-size: 11.5px; font-weight: 600; color: var(--text-muted); }

.auth-secondary-cta {
  width: 100%;
  min-height: 44px;
  padding: 10px 14px;
  border-radius: 12px;
  background: rgba(0, 194, 255, 0.08);
  border: 1px solid rgba(0, 194, 255, 0.28);
  color: #7dd3fc;
  font-size: 13px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  transition: background 0.2s, border-color 0.2s;
}
.auth-secondary-cta:hover {
  background: rgba(0, 194, 255, 0.14);
  border-color: rgba(0, 194, 255, 0.5);
}

.auth-utility-links {
  margin-top: 16px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.auth-util-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  padding: 8px;
  border-radius: 9px;
  font-size: 12.5px;
  color: var(--text-secondary);
  transition: background 0.15s, color 0.15s;
}
.auth-util-btn:hover { background: rgba(255, 255, 255, 0.04); color: var(--accent-cyan); }

/* Subtle dark-glass WhatsApp help row (blends cleanly with obsidian theme) */
.auth-wa-subtle-row {
  margin-top: 14px;
  padding: 10px 14px;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.025);
  border: 1px solid rgba(255, 255, 255, 0.08);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.auth-wa-subtle-copy {
  font-size: 12.5px;
  color: var(--text-secondary);
}

.auth-wa-subtle-btn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 6px 12px;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.12);
  color: var(--text-primary);
  font-size: 12px;
  font-weight: 700;
  white-space: nowrap;
  transition: border-color 0.2s, background 0.2s, color 0.2s;
}

.auth-wa-subtle-btn svg {
  color: #38bdf8;
  transition: color 0.2s;
}

.auth-wa-subtle-btn:hover {
  border-color: rgba(0, 194, 255, 0.45);
  background: rgba(0, 194, 255, 0.1);
  color: #7dd3fc;
}

.auth-bottom-switch {
  text-align: center;
  margin-top: 18px;
  font-size: 13px;
  color: var(--text-secondary);
}

.auth-text-link {
  color: var(--accent-cyan);
  font-weight: 700;
  font-size: 13px;
  transition: opacity 0.15s;
}
.auth-text-link:hover { opacity: 0.8; text-decoration: underline; }

.auth-back-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: var(--text-secondary);
  margin-bottom: 18px;
  transition: color 0.15s;
}
.auth-back-link:hover { color: var(--text-primary); }

/* ─── OTP Steps & 6-Box Input ─────────────────────────────── */
.auth-step-indicator {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 18px;
}

.auth-step {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 700;
  padding: 4px 10px;
  border-radius: 999px;
}

.auth-step.done {
  background: rgba(99, 102, 241, 0.16);
  color: #a5b4fc;
  border: 1px solid rgba(99, 102, 241, 0.35);
}

.auth-step.active {
  background: rgba(0, 194, 255, 0.14);
  color: #38bdf8;
  border: 1px solid rgba(0, 194, 255, 0.35);
}

.auth-step-line { flex: 1; height: 1px; background: var(--border-default); }

.auth-otp-boxes {
  display: grid;
  grid-template-columns: repeat(6, 1fr);
  gap: 8px;
}

.auth-otp-box {
  height: 54px;
  border-radius: 12px;
  text-align: center;
  font-size: 22px;
  font-weight: 800;
  font-family: 'JetBrains Mono', monospace;
  background: var(--bg-input);
  border: 1.5px solid var(--border-default);
  color: var(--text-primary);
  transition: border-color 0.2s, box-shadow 0.2s, background 0.2s;
}

.auth-otp-box.filled {
  border-color: rgba(0, 194, 255, 0.55);
  background: rgba(0, 194, 255, 0.06);
}

.auth-otp-box:focus {
  outline: none;
  border-color: var(--accent-cyan);
  box-shadow: 0 0 0 3px rgba(0, 194, 255, 0.18);
}

.auth-otp-actions {
  margin-top: 18px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}

/* ─── Alerts & Strength ───────────────────────────────────── */
.auth-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 11px 14px;
  border-radius: 11px;
  font-size: 13px;
  line-height: 1.55;
}
.auth-alert-error {
  background: rgba(239, 68, 68, 0.12);
  border: 1px solid rgba(239, 68, 68, 0.32);
  color: #fca5a5;
}
.auth-alert-success {
  background: rgba(0, 194, 255, 0.12);
  border: 1px solid rgba(0, 194, 255, 0.35);
  color: #bae6fd;
}

.pw-strength { display: flex; align-items: center; gap: 8px; }
.pw-strength-bars { display: flex; gap: 4px; flex: 1; }
.pw-strength-bar { flex: 1; height: 4px; border-radius: 99px; transition: background 0.3s; }
.pw-strength-label { font-size: 11.5px; font-weight: 700; min-width: 44px; text-align: end; }

.auth-spinner {
  display: inline-block;
  width: 15px;
  height: 15px;
  border: 2px solid rgba(255, 255, 255, 0.35);
  border-top-color: #ffffff;
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}

.auth-state-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 14px;
  padding: 24px 0;
}

.auth-state-circle {
  width: 68px;
  height: 68px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
}
.auth-state-circle.info { background: rgba(0, 194, 255, 0.12); color: #38bdf8; border: 1px solid rgba(0, 194, 255, 0.3); }
.auth-state-circle.ok { background: rgba(0, 194, 255, 0.14); color: #38bdf8; border: 1px solid rgba(0, 194, 255, 0.35); }
.auth-state-circle.err { background: rgba(239, 68, 68, 0.12); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.3); }

.auth-wa-block-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 12px 16px;
  border-radius: 12px;
  background: rgba(0, 194, 255, 0.1);
  border: 1px solid rgba(0, 194, 255, 0.35);
  color: #7dd3fc;
  font-weight: 700;
  font-size: 13.5px;
  transition: background 0.2s;
}
.auth-wa-block-btn:hover { background: rgba(0, 194, 255, 0.18); }

/* ═══════════════════════════════════════════════════════════════════════
   CREATIVE ANIMATED SHOWCASE PANEL (Obsidian • Electric Cyan • Indigo)
   ═══════════════════════════════════════════════════════════════════════ */
.auth-showcase-pane {
  position: relative;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 44px 36px;
  background:
    radial-gradient(circle at 22% 18%, rgba(0, 194, 255, 0.17) 0%, transparent 45%),
    radial-gradient(circle at 82% 80%, rgba(99, 102, 241, 0.2) 0%, transparent 48%),
    linear-gradient(155deg, #050811 0%, #081020 50%, #090717 100%);
}

/* Subtle perspective dot-grid */
.auth-grid-bg {
  position: absolute;
  inset: 0;
  background-image:
    linear-gradient(rgba(0, 194, 255, 0.045) 1px, transparent 1px),
    linear-gradient(90deg, rgba(0, 194, 255, 0.045) 1px, transparent 1px);
  background-size: 44px 44px;
  mask-image: radial-gradient(circle at 50% 50%, rgba(0, 0, 0, 0.9) 15%, transparent 78%);
  pointer-events: none;
}

/* Floating ambient light orbs */
.auth-orb {
  position: absolute;
  border-radius: 50%;
  filter: blur(75px);
  pointer-events: none;
  opacity: 0.42;
}

.auth-orb-cyan {
  width: 300px;
  height: 300px;
  top: -70px;
  right: -60px;
  background: #00C2FF;
  animation: ccmsOrbFloat 11s ease-in-out infinite alternate;
}

.auth-orb-indigo {
  width: 320px;
  height: 320px;
  bottom: -90px;
  left: -70px;
  background: #6366F1;
  animation: ccmsOrbFloat 13s ease-in-out infinite alternate-reverse;
}

@keyframes ccmsOrbFloat {
  from { transform: translate(0, 0) scale(1); }
  to   { transform: translate(24px, -22px) scale(1.12); }
}

.auth-showcase-lines {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
}

/* Traveling luminous data pulse along SVG circuits */
.auth-signal-travel {
  stroke-dasharray: 85 520;
  stroke-dashoffset: 605;
  animation: ccmsCircuitTravel 5.5s linear infinite;
}

.auth-signal-travel.delay {
  animation-delay: 2.6s;
  animation-duration: 6.2s;
}

@keyframes ccmsCircuitTravel {
  to { stroke-dashoffset: -120; }
}

.auth-sparkle-float {
  transform-box: fill-box;
  transform-origin: center;
  animation: ccmsSparklePulse 3.6s ease-in-out infinite;
}

.auth-sparkle-float.delay {
  animation-delay: 1.8s;
}

@keyframes ccmsSparklePulse {
  0%, 100% { transform: scale(1) rotate(0deg); opacity: 0.85; }
  50%      { transform: scale(1.14) rotate(12deg); opacity: 1; }
}

/* Stage Wrapper */
.auth-showcase-stage {
  position: relative;
  z-index: 2;
  width: 100%;
  max-width: 440px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 20px;
}

/* HERO BIG LOGO + ORBITAL RINGS */
.auth-hero-emblem {
  position: relative;
  width: 124px;
  height: 124px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.auth-emblem-ring {
  position: absolute;
  inset: 0;
  border-radius: 50%;
  pointer-events: none;
}

.auth-emblem-ring.outer {
  border: 1.5px solid transparent;
  border-top-color: rgba(0, 194, 255, 0.75);
  border-right-color: rgba(99, 102, 241, 0.45);
  animation: ccmsOrbit 10s linear infinite;
}

.auth-emblem-ring.inner {
  inset: 10px;
  border: 1px dashed rgba(0, 194, 255, 0.28);
  animation: ccmsOrbit 16s linear infinite reverse;
}

@keyframes ccmsOrbit {
  to { transform: rotate(360deg); }
}

.auth-emblem-core {
  width: 92px;
  height: 92px;
  border-radius: 26px;
  background: linear-gradient(145deg, rgba(13, 21, 36, 0.96) 0%, rgba(7, 10, 18, 0.98) 100%);
  border: 1px solid rgba(0, 194, 255, 0.4);
  padding: 13px;
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow:
    0 0 42px rgba(0, 194, 255, 0.28),
    0 18px 40px rgba(0, 0, 0, 0.6),
    inset 0 1px 0 rgba(255, 255, 255, 0.12);
}

.auth-emblem-img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  filter: drop-shadow(0 0 12px rgba(0, 194, 255, 0.35));
}

.auth-hero-brand-line {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  margin-top: -6px;
}

.auth-hero-wordmark {
  font-size: 16px;
  font-weight: 900;
  letter-spacing: 0.16em;
  color: #ffffff;
}

.auth-hero-sep {
  color: #00C2FF;
}

.auth-hero-sub {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.14em;
  color: #7dd3fc;
}

/* ANIMATED ROTATING SPOTLIGHT CARD */
.auth-spotlight-card {
  width: 100%;
  background: rgba(11, 15, 25, 0.78);
  backdrop-filter: blur(18px);
  border: 1px solid rgba(0, 194, 255, 0.22);
  border-top: 1px solid rgba(0, 194, 255, 0.42);
  border-radius: 24px;
  padding: 26px 24px 20px;
  box-shadow:
    0 28px 68px rgba(0, 0, 0, 0.58),
    0 0 40px rgba(0, 194, 255, 0.08);
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.auth-slide-stage {
  min-height: 214px;
  display: flex;
  flex-direction: column;
  gap: 13px;
  animation: ccmsSlideReveal 0.65s cubic-bezier(0.22, 1, 0.36, 1) both;
}

@keyframes ccmsSlideReveal {
  0% {
    opacity: 0;
    transform: translateY(14px) scale(0.985);
    filter: blur(4px);
  }
  100% {
    opacity: 1;
    transform: translateY(0) scale(1);
    filter: blur(0);
  }
}

.auth-slide-eyebrow-row {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}

.auth-slide-icon-box {
  width: 36px;
  height: 36px;
  border-radius: 11px;
  background: linear-gradient(135deg, rgba(0, 194, 255, 0.18), rgba(99, 102, 241, 0.22));
  border: 1px solid rgba(0, 194, 255, 0.32);
  color: #38bdf8;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.auth-slide-eyebrow {
  font-size: 12px;
  font-weight: 700;
  color: #7dd3fc;
  letter-spacing: 0.04em;
}

.auth-slide-title {
  font-size: 22px;
  font-weight: 800;
  line-height: 1.4;
  background: linear-gradient(120deg, #ffffff 10%, #bae6fd 65%, #c7d2fe 100%);
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  background-clip: text;
}

.auth-slide-desc {
  font-size: 13.5px;
  line-height: 1.7;
  color: #94a3b8;
}

.auth-slide-metrics {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin-top: auto;
  padding-top: 6px;
}

.auth-metric-chip {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.035);
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.auth-metric-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}

.auth-metric-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.auth-metric-label {
  font-size: 10.5px;
  color: #94a3b8;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.auth-metric-val {
  font-size: 13px;
  font-weight: 800;
  font-family: 'JetBrains Mono', monospace;
}

/* Story-style Progress Indicator Bars */
.auth-slide-bars {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 8px;
}

.auth-slide-bar-track {
  height: 4px;
  border-radius: 99px;
  background: rgba(255, 255, 255, 0.12);
  overflow: hidden;
  position: relative;
  transition: background 0.2s;
}

.auth-slide-bar-track:hover {
  background: rgba(255, 255, 255, 0.22);
}

.auth-slide-bar-fill {
  display: block;
  height: 100%;
  width: 0%;
  border-radius: 99px;
  background: linear-gradient(90deg, #00C2FF, #818CF8);
}

.auth-slide-bar-fill.running {
  animation: ccmsBarFill ${SLIDE_DURATION_MS}ms linear forwards;
}

.auth-slide-bar-fill.paused {
  width: 100%;
}

@keyframes ccmsBarFill {
  from { width: 0%; }
  to   { width: 100%; }
}

/* Bottom Trust Pills */
.auth-bottom-badges {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 10px;
}

.auth-mini-stat {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.035);
  border: 1px solid rgba(255, 255, 255, 0.08);
  color: #cbd5e1;
  font-size: 12px;
  font-weight: 600;
}

.auth-mini-stat .material-symbols-outlined {
  font-size: 16px;
  color: #00C2FF;
}

/* ─── Sleek Dark-Glass Floating WhatsApp Support FAB ──────── */
.auth-wa-fab-wrap {
  position: fixed;
  bottom: calc(20px + var(--safe-bottom, 0px));
  inset-inline-start: 20px;
  z-index: 45;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
}

.auth-wa-fab {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  padding: 7px 14px 7px 8px;
  border-radius: 999px;
  background: rgba(14, 18, 28, 0.92);
  backdrop-filter: blur(12px);
  border: 1px solid rgba(0, 194, 255, 0.35);
  color: #f8fafc;
  font-size: 12.5px;
  font-weight: 700;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.55), 0 0 18px rgba(0, 194, 255, 0.15);
  transition: transform 0.18s ease, border-color 0.2s ease, box-shadow 0.2s ease;
}

.auth-wa-fab:hover {
  transform: translateY(-2px);
  border-color: rgba(0, 194, 255, 0.65);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65), 0 0 24px rgba(0, 194, 255, 0.28);
}

.auth-wa-fab-badge {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  background: linear-gradient(135deg, #0088ff 0%, #4f46e5 100%);
  color: #ffffff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.auth-wa-popover {
  width: min(324px, calc(100vw - 32px));
  background: #0d111a;
  border: 1px solid rgba(0, 194, 255, 0.3);
  border-radius: 18px;
  padding: 16px;
  box-shadow: 0 22px 54px rgba(0, 0, 0, 0.72);
  animation: authFadeIn 0.2s ease-out both;
}

.auth-wa-pop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: #f8fafc;
  font-size: 13.5px;
  margin-bottom: 8px;
}

.auth-wa-icon-dot {
  width: 28px;
  height: 28px;
  border-radius: 9px;
  background: rgba(0, 194, 255, 0.15);
  color: #38bdf8;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.auth-wa-pop-close {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary);
  background: rgba(255, 255, 255, 0.05);
}
.auth-wa-pop-close:hover { color: #ffffff; background: rgba(255, 255, 255, 0.1); }

.auth-wa-pop-sub {
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.55;
  margin-bottom: 12px;
}

.auth-wa-pop-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.auth-wa-pop-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 12px;
  background: #141925;
  border: 1px solid rgba(255, 255, 255, 0.08);
  transition: border-color 0.2s, background 0.2s;
}
.auth-wa-pop-item:hover {
  border-color: rgba(0, 194, 255, 0.45);
  background: rgba(0, 194, 255, 0.08);
}

.auth-wa-pop-label { font-size: 12.5px; font-weight: 700; color: var(--text-primary); }
.auth-wa-pop-phone { font-size: 12px; color: var(--text-secondary); font-family: 'JetBrains Mono', monospace; }

.auth-wa-pop-go {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 10px;
  border-radius: 8px;
  background: rgba(0, 194, 255, 0.14);
  color: #7dd3fc;
  font-size: 11.5px;
  font-weight: 700;
}

/* ─── Responsive (Tablet & Mobile) ────────────────────────── */
@media (max-width: 960px) {
  .auth-split-shell {
    grid-template-columns: 1fr;
  }

  .auth-showcase-pane {
    display: none;
  }

  .auth-form-pane {
    border-inline-end: none;
    padding: 20px 16px 88px;
    justify-content: flex-start;
  }

  .auth-top-bar {
    margin-bottom: 16px;
  }

  .auth-mobile-spotlight {
    display: block;
    margin-bottom: 18px;
    padding: 11px 14px;
    border-radius: 14px;
    background: linear-gradient(135deg, rgba(0, 194, 255, 0.09) 0%, rgba(99, 102, 241, 0.11) 100%);
    border: 1px solid rgba(0, 194, 255, 0.24);
    overflow: hidden;
  }

  .auth-mobile-slide-anim {
    display: flex;
    align-items: center;
    gap: 11px;
    animation: ccmsSlideReveal 0.55s cubic-bezier(0.22, 1, 0.36, 1) both;
  }

  .auth-mobile-slide-icon {
    font-size: 22px;
    color: #00C2FF;
    flex-shrink: 0;
  }

  .auth-mobile-slide-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .auth-mobile-slide-copy strong {
    font-size: 13px;
    font-weight: 800;
    color: #ffffff;
  }

  .auth-mobile-slide-copy span {
    font-size: 11px;
    color: #7dd3fc;
  }

  .auth-main-title {
    font-size: 22px;
  }
}

@media (max-width: 520px) {
  .auth-two-col {
    grid-template-columns: 1fr;
  }

  .auth-otp-box {
    height: 48px;
    font-size: 20px;
  }
}
`;

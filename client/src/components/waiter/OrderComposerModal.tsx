import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { LoadingSpinner } from '../ui/LoadingSpinner';
import { useLanguage } from '../../context/LanguageContext';
import { useToast } from '../../context/ToastContext';
import { dataService } from '../../services';
import { apiErrorMessage } from '../../services/http';
import { formatCurrency } from '../../utils/format';
import type { KitchenOrder, WaiterActiveSession, WaiterMenuProduct, WaiterMenuResponse } from '../../types';

interface CartLine {
  product: WaiterMenuProduct;
  quantity: number;
  notes: string;
}

interface Props {
  session: WaiterActiveSession;
  onClose: () => void;
  onOrderCreated: (order: KitchenOrder) => void;
}

function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function OrderComposerModal({ session, onClose, onOrderCreated }: Props) {
  const { language, isRtl } = useLanguage();
  const { toast } = useToast();

  const [menu, setMenu] = useState<WaiterMenuResponse | null>(null);
  const [loadingMenu, setLoadingMenu] = useState(true);
  const [menuError, setMenuError] = useState('');

  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [search, setSearch] = useState('');
  const [cart, setCart] = useState<Record<string, CartLine>>({});
  const [orderNotes, setOrderNotes] = useState('');
  const [step, setStep] = useState<'select' | 'review'>('select');
  const [submitting, setSubmitting] = useState(false);

  // Idempotency key locked for the lifetime of this draft submission
  const clientRequestIdRef = useRef<string>(makeUuid());

  const loadMenu = async () => {
    setLoadingMenu(true);
    setMenuError('');
    try {
      const data = await dataService.getWaiterMenu();
      setMenu(data);
    } catch (err) {
      setMenuError(apiErrorMessage(err, language === 'ar' ? 'فشل تحميل قائمة المنتجات' : 'Failed to load menu'));
    } finally {
      setLoadingMenu(false);
    }
  };

  useEffect(() => {
    loadMenu();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const categories = menu?.categories ?? [];
  const products = menu?.products ?? [];
  const hasUncategorized = useMemo(() => products.some((p) => !p.category_id), [products]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      if (q && !p.name.toLowerCase().includes(q)) return false;
      if (selectedCategory === 'all') return true;
      if (selectedCategory === 'uncategorized') return !p.category_id;
      return p.category_id === selectedCategory;
    });
  }, [products, search, selectedCategory]);

  const cartLines = useMemo(() => Object.values(cart).filter((l) => l.quantity > 0), [cart]);
  const totalItemsCount = useMemo(() => cartLines.reduce((sum, l) => sum + l.quantity, 0), [cartLines]);
  const totalAmount = useMemo(
    () => Math.round(cartLines.reduce((sum, l) => sum + l.product.price * l.quantity, 0) * 100) / 100,
    [cartLines]
  );

  const adjustQty = (product: WaiterMenuProduct, delta: number) => {
    setCart((prev) => {
      const cur = prev[product.id];
      const nextQty = (cur?.quantity ?? 0) + delta;
      if (nextQty <= 0) {
        const copy = { ...prev };
        delete copy[product.id];
        return copy;
      }
      if (nextQty > product.stock) {
        toast(
          language === 'ar'
            ? `المتاح من "${product.name}" هو ${product.stock} فقط`
            : `Only ${product.stock} of "${product.name}" available`,
          'info'
        );
        return prev;
      }
      if (nextQty > 99) return prev;
      return {
        ...prev,
        [product.id]: {
          product,
          quantity: nextQty,
          notes: cur?.notes ?? '',
        },
      };
    });
  };

  const setLineNote = (productId: string, note: string) => {
    setCart((prev) => {
      const cur = prev[productId];
      if (!cur) return prev;
      return { ...prev, [productId]: { ...cur, notes: note } };
    });
  };

  const handleConfirm = async () => {
    if (cartLines.length === 0 || submitting) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      toast(language === 'ar' ? 'لا يوجد اتصال بالإنترنت حالياً' : 'You are offline', 'error');
      return;
    }

    setSubmitting(true);
    try {
      const created = await dataService.createKitchenOrder({
        session_id: session.id,
        items: cartLines.map((l) => ({
          product_id: l.product.id,
          quantity: l.quantity,
          notes: l.notes.trim() || null,
        })),
        notes: orderNotes.trim() || null,
        client_request_id: clientRequestIdRef.current,
      });
      toast(
        language === 'ar'
          ? `تم إرسال الطلب #${created.order_number} إلى المطبخ بنجاح`
          : `Order #${created.order_number} sent to kitchen`,
        'success'
      );
      onOrderCreated(created);
    } catch (err: any) {
      const code = err?.response?.data?.error?.code;
      toast(apiErrorMessage(err, language === 'ar' ? 'تعذر إرسال الطلب' : 'Failed to submit order'), 'error');
      // If stock changed on server, refresh menu & generate new idempotency key for adjusted cart
      if (code === 'INSUFFICIENT_STOCK' || code === 'PRODUCT_UNAVAILABLE') {
        clientRequestIdRef.current = makeUuid();
        loadMenu();
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 120,
        background: 'var(--bg-base)',
        display: 'flex',
        flexDirection: 'column',
        direction: isRtl ? 'rtl' : 'ltr',
      }}
    >
      {/* Top Bar */}
      <header
        style={{
          padding: '14px 18px',
          background: 'var(--bg-surface)',
          borderBottom: '1px solid var(--border-default)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 }}>
          <button
            type="button"
            onClick={() => (step === 'review' ? setStep('select') : onClose())}
            style={{
              width: '40px',
              height: '40px',
              borderRadius: '10px',
              border: '1px solid var(--border-default)',
              background: 'var(--bg-elevated)',
              color: 'var(--text-primary)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>
              {step === 'review' ? (isRtl ? 'arrow_forward' : 'arrow_back') : 'close'}
            </span>
          </button>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: '16px', fontWeight: 700, color: 'var(--text-primary)', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span>{step === 'review' ? (language === 'ar' ? 'مراجعة وتأكيد الطلب' : 'Review & Confirm Order') : (language === 'ar' ? 'إضافة طلب جديد' : 'Add New Order')}</span>
              <span
                style={{
                  fontSize: '12px',
                  fontWeight: 700,
                  padding: '2px 10px',
                  borderRadius: '999px',
                  background: 'rgba(0, 194, 255, 0.14)',
                  color: 'var(--accent-cyan)',
                  border: '1px solid rgba(0, 194, 255, 0.3)',
                }}
              >
                {session.location_label}
              </span>
            </div>
            {session.customer_name && (
              <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{session.customer_name}</div>
            )}
          </div>
        </div>

        {step === 'select' && totalItemsCount > 0 && (
          <button
            type="button"
            onClick={() => setStep('review')}
            style={{
              padding: '8px 14px',
              borderRadius: '10px',
              border: '1px solid rgba(34, 197, 94, 0.4)',
              background: 'rgba(34, 197, 94, 0.14)',
              color: 'var(--accent-green)',
              fontWeight: 700,
              fontSize: '13px',
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              flexShrink: 0,
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>shopping_bag</span>
            <span>{totalItemsCount}</span>
          </button>
        )}
      </header>

      {/* Body */}
      {step === 'select' ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          {/* Category Tabs & Search */}
          <div
            style={{
              padding: '12px 16px',
              background: 'var(--bg-surface)',
              borderBottom: '1px solid var(--border-default)',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
              flexShrink: 0,
            }}
          >
            {/* Dynamic Category Pills */}
            <div style={{ display: 'flex', gap: '8px', overflowX: 'auto', paddingBottom: '2px', WebkitOverflowScrolling: 'touch' }}>
              <button
                type="button"
                onClick={() => setSelectedCategory('all')}
                style={{
                  padding: '8px 16px',
                  borderRadius: '999px',
                  border: selectedCategory === 'all' ? '1.5px solid var(--accent-cyan)' : '1px solid var(--border-default)',
                  background: selectedCategory === 'all' ? 'rgba(0, 194, 255, 0.16)' : 'var(--bg-elevated)',
                  color: selectedCategory === 'all' ? 'var(--accent-cyan)' : 'var(--text-secondary)',
                  fontSize: '13px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                {language === 'ar' ? 'الكل' : 'All'} ({products.length})
              </button>

              {categories.map((cat) => {
                const active = selectedCategory === cat.id;
                const catColor = cat.color || '#00C2FF';
                const cnt = products.filter((p) => p.category_id === cat.id).length;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setSelectedCategory(cat.id)}
                    style={{
                      padding: '8px 16px',
                      borderRadius: '999px',
                      border: active ? `1.5px solid ${catColor}` : '1px solid var(--border-default)',
                      background: active ? `${catColor}22` : 'var(--bg-elevated)',
                      color: active ? catColor : 'var(--text-secondary)',
                      fontSize: '13px',
                      fontWeight: 700,
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>{cat.icon || 'restaurant'}</span>
                    <span>{cat.name}</span>
                    <span style={{ opacity: 0.75 }}>({cnt})</span>
                  </button>
                );
              })}

              {hasUncategorized && (
                <button
                  type="button"
                  onClick={() => setSelectedCategory('uncategorized')}
                  style={{
                    padding: '8px 16px',
                    borderRadius: '999px',
                    border: selectedCategory === 'uncategorized' ? '1.5px solid var(--accent-yellow)' : '1px solid var(--border-default)',
                    background: selectedCategory === 'uncategorized' ? 'rgba(245, 158, 11, 0.16)' : 'var(--bg-elevated)',
                    color: selectedCategory === 'uncategorized' ? 'var(--accent-yellow)' : 'var(--text-secondary)',
                    fontSize: '13px',
                    fontWeight: 700,
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  {language === 'ar' ? 'أخرى' : 'Other'}
                </button>
              )}
            </div>

            {/* Search input */}
            <div style={{ position: 'relative' }}>
              <span
                className="material-symbols-outlined"
                style={{
                  position: 'absolute',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  [isRtl ? 'right' : 'left']: '12px',
                  fontSize: '18px',
                  color: 'var(--text-muted)',
                  pointerEvents: 'none',
                }}
              >
                search
              </span>
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={language === 'ar' ? 'ابحث عن منتج...' : 'Search menu items...'}
                style={{
                  width: '100%',
                  padding: isRtl ? '10px 38px 10px 14px' : '10px 14px 10px 38px',
                  borderRadius: '10px',
                  border: '1px solid var(--border-default)',
                  background: 'var(--bg-input)',
                  color: 'var(--text-primary)',
                  fontSize: '14px',
                  outline: 'none',
                }}
              />
            </div>
          </div>

          {/* Product Grid */}
          <div style={{ flex: 1, overflowY: 'auto', padding: '16px' }}>
            {loadingMenu ? (
              <LoadingSpinner label={language === 'ar' ? 'جاري تحميل المنيو...' : 'Loading menu...'} />
            ) : menuError ? (
              <div style={{ textAlign: 'center', padding: '40px 16px', color: 'var(--accent-red)' }}>
                <p style={{ marginBottom: '12px' }}>{menuError}</p>
                <Button onClick={loadMenu}>{language === 'ar' ? 'إعادة المحاولة' : 'Retry'}</Button>
              </div>
            ) : filteredProducts.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '48px 16px', color: 'var(--text-muted)' }}>
                {language === 'ar' ? 'لا توجد منتجات متاحة في هذا القسم' : 'No products in this category'}
              </div>
            ) : (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(min(260px, 100%), 1fr))',
                  gap: '12px',
                  paddingBottom: '90px',
                }}
              >
                {filteredProducts.map((prod) => {
                  const inCart = cart[prod.id];
                  const qty = inCart?.quantity ?? 0;
                  const outOfStock = prod.stock <= 0;
                  const cat = categories.find((c) => c.id === prod.category_id);
                  const catColor = cat?.color || '#00C2FF';

                  return (
                    <div
                      key={prod.id}
                      style={{
                        padding: '14px',
                        borderRadius: '14px',
                        background: qty > 0 ? 'rgba(0, 194, 255, 0.06)' : 'var(--bg-surface)',
                        border: qty > 0
                          ? '1.5px solid var(--accent-cyan)'
                          : outOfStock
                            ? '1px solid rgba(239, 68, 68, 0.25)'
                            : '1px solid var(--border-default)',
                        opacity: outOfStock ? 0.55 : 1,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '10px',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: '15px', fontWeight: 700, color: 'var(--text-primary)' }}>{prod.name}</div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '4px', flexWrap: 'wrap' }}>
                            {cat && (
                              <span
                                style={{
                                  fontSize: '10px',
                                  fontWeight: 700,
                                  padding: '2px 7px',
                                  borderRadius: '999px',
                                  background: `${catColor}1A`,
                                  color: catColor,
                                }}
                              >
                                {cat.name}
                              </span>
                            )}
                            <span
                              style={{
                                fontSize: '11px',
                                fontWeight: 600,
                                color: outOfStock ? 'var(--accent-red)' : prod.stock <= 5 ? 'var(--accent-yellow)' : 'var(--text-muted)',
                              }}
                            >
                              {outOfStock
                                ? (language === 'ar' ? 'نفد من المخزون' : 'Out of stock')
                                : (language === 'ar' ? `متاح: ${prod.stock}` : `Stock: ${prod.stock}`)}
                            </span>
                          </div>
                        </div>

                        <div
                          style={{
                            fontFamily: 'JetBrains Mono, monospace',
                            fontSize: '15px',
                            fontWeight: 800,
                            color: 'var(--accent-green)',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {formatCurrency(prod.price)}
                        </div>
                      </div>

                      {/* +/- Stepper */}
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginTop: 'auto' }}>
                        {qty === 0 ? (
                          <button
                            type="button"
                            disabled={outOfStock}
                            onClick={() => adjustQty(prod, 1)}
                            style={{
                              width: '100%',
                              minHeight: '42px',
                              borderRadius: '10px',
                              border: '1px solid rgba(0, 194, 255, 0.35)',
                              background: outOfStock ? 'var(--bg-elevated)' : 'rgba(0, 194, 255, 0.12)',
                              color: outOfStock ? 'var(--text-muted)' : 'var(--accent-cyan)',
                              fontWeight: 700,
                              fontSize: '13px',
                              cursor: outOfStock ? 'not-allowed' : 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              gap: '6px',
                            }}
                          >
                            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>add</span>
                            {outOfStock
                              ? (language === 'ar' ? 'غير متوفر' : 'Unavailable')
                              : (language === 'ar' ? 'إضافة للطلب' : 'Add')}
                          </button>
                        ) : (
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', width: '100%' }}>
                            <button
                              type="button"
                              onClick={() => adjustQty(prod, -1)}
                              style={{
                                width: '44px',
                                height: '42px',
                                borderRadius: '10px',
                                border: '1px solid rgba(239, 68, 68, 0.35)',
                                background: 'rgba(239, 68, 68, 0.12)',
                                color: 'var(--accent-red)',
                                fontSize: '20px',
                                fontWeight: 800,
                                cursor: 'pointer',
                              }}
                            >
                              −
                            </button>
                            <div
                              style={{
                                flex: 1,
                                textAlign: 'center',
                                fontFamily: 'JetBrains Mono, monospace',
                                fontSize: '17px',
                                fontWeight: 800,
                                color: 'var(--text-primary)',
                              }}
                            >
                              {qty}
                            </div>
                            <button
                              type="button"
                              disabled={qty >= prod.stock}
                              onClick={() => adjustQty(prod, 1)}
                              style={{
                                width: '44px',
                                height: '42px',
                                borderRadius: '10px',
                                border: '1px solid rgba(34, 197, 94, 0.4)',
                                background: qty >= prod.stock ? 'var(--bg-elevated)' : 'rgba(34, 197, 94, 0.16)',
                                color: qty >= prod.stock ? 'var(--text-muted)' : 'var(--accent-green)',
                                fontSize: '20px',
                                fontWeight: 800,
                                cursor: qty >= prod.stock ? 'not-allowed' : 'pointer',
                              }}
                            >
                              +
                            </button>
                          </div>
                        )}
                      </div>

                      {/* Per-item note input when in cart */}
                      {qty > 0 && (
                        <input
                          type="text"
                          value={inCart.notes}
                          onChange={(e) => setLineNote(prod.id, e.target.value)}
                          maxLength={200}
                          placeholder={language === 'ar' ? 'ملاحظة للشيف (مثال: بدون سكر، سبايسي)...' : 'Note for chef (e.g. no sugar, spicy)...'}
                          style={{
                            width: '100%',
                            padding: '7px 10px',
                            borderRadius: '8px',
                            border: '1px solid rgba(245, 158, 11, 0.3)',
                            background: 'var(--bg-input)',
                            color: 'var(--text-primary)',
                            fontSize: '12px',
                            outline: 'none',
                          }}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Sticky Bottom Checkout Bar */}
          <div
            style={{
              padding: '14px 18px',
              background: 'var(--bg-surface)',
              borderTop: '1px solid var(--border-default)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '14px',
              flexShrink: 0,
            }}
          >
            <div>
              <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                {language === 'ar' ? `${totalItemsCount} صنف محدد` : `${totalItemsCount} item(s) selected`}
              </div>
              <div style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: '18px', fontWeight: 800, color: 'var(--accent-green)' }}>
                {formatCurrency(totalAmount)}
              </div>
            </div>
            <Button
              disabled={cartLines.length === 0}
              onClick={() => setStep('review')}
              style={{
                minHeight: '46px',
                padding: '0 24px',
                fontSize: '15px',
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
              }}
            >
              <span>{language === 'ar' ? 'مراجعة الطلب' : 'Review Order'}</span>
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                {isRtl ? 'arrow_back' : 'arrow_forward'}
              </span>
            </Button>
          </div>
        </div>
      ) : (
        /* Step 2: Review & Confirm */
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          <div style={{ flex: 1, overflowY: 'auto', padding: '18px', maxWidth: '720px', width: '100%', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div style={{ fontSize: '14px', fontWeight: 700, color: 'var(--text-secondary)' }}>
              {language === 'ar' ? `أصناف الطلب (${totalItemsCount})` : `Order Items (${totalItemsCount})`}
            </div>

            {cartLines.map((line) => (
              <div
                key={line.product.id}
                style={{
                  padding: '14px',
                  borderRadius: '12px',
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border-default)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
                  <div>
                    <div style={{ fontSize: '15px', fontWeight: 700, color: 'var(--text-primary)' }}>{line.product.name}</div>
                    <div style={{ fontSize: '12px', color: 'var(--text-muted)', fontFamily: 'JetBrains Mono, monospace' }}>
                      {formatCurrency(line.product.price)} × {line.quantity}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <button
                        type="button"
                        onClick={() => adjustQty(line.product, -1)}
                        style={{
                          width: '34px',
                          height: '34px',
                          borderRadius: '8px',
                          border: '1px solid var(--border-default)',
                          background: 'var(--bg-elevated)',
                          color: 'var(--text-primary)',
                          fontWeight: 800,
                          cursor: 'pointer',
                        }}
                      >
                        −
                      </button>
                      <span style={{ minWidth: '24px', textAlign: 'center', fontWeight: 800, fontFamily: 'JetBrains Mono, monospace' }}>
                        {line.quantity}
                      </span>
                      <button
                        type="button"
                        onClick={() => adjustQty(line.product, 1)}
                        style={{
                          width: '34px',
                          height: '34px',
                          borderRadius: '8px',
                          border: '1px solid var(--border-default)',
                          background: 'var(--bg-elevated)',
                          color: 'var(--text-primary)',
                          fontWeight: 800,
                          cursor: 'pointer',
                        }}
                      >
                        +
                      </button>
                    </div>
                    <span style={{ fontFamily: 'JetBrains Mono, monospace', fontWeight: 800, color: 'var(--accent-green)', minWidth: '72px', textAlign: 'end' }}>
                      {formatCurrency(line.product.price * line.quantity)}
                    </span>
                  </div>
                </div>
                <input
                  type="text"
                  value={line.notes}
                  onChange={(e) => setLineNote(line.product.id, e.target.value)}
                  maxLength={200}
                  placeholder={language === 'ar' ? 'ملاحظة خاصة لهذا الصنف (اختياري)...' : 'Item note (optional)...'}
                  style={{
                    width: '100%',
                    padding: '8px 10px',
                    borderRadius: '8px',
                    border: '1px solid var(--border-default)',
                    background: 'var(--bg-input)',
                    color: 'var(--text-primary)',
                    fontSize: '12px',
                    outline: 'none',
                  }}
                />
              </div>
            ))}

            {/* General Order Note */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '13px', fontWeight: 600, color: 'var(--text-secondary)' }}>
                {language === 'ar' ? 'ملاحظة عامة للمطبخ (اختياري)' : 'General Kitchen Note (optional)'}
              </label>
              <textarea
                rows={2}
                maxLength={200}
                value={orderNotes}
                onChange={(e) => setOrderNotes(e.target.value)}
                placeholder={language === 'ar' ? 'مثال: يجهز بسرعة / مع ثلج إضافي...' : 'e.g. Rush order / extra ice...'}
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  borderRadius: '10px',
                  border: '1px solid var(--border-default)',
                  background: 'var(--bg-input)',
                  color: 'var(--text-primary)',
                  fontSize: '13px',
                  resize: 'none',
                  outline: 'none',
                }}
              />
            </div>

            <div
              style={{
                padding: '14px 16px',
                borderRadius: '12px',
                background: 'rgba(0, 194, 255, 0.06)',
                border: '1px solid rgba(0, 194, 255, 0.25)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <div>
                <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)' }}>
                  {language === 'ar' ? 'إجمالي قيمة الطلب' : 'Order Total'}
                </div>
                <div style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                  {language === 'ar'
                    ? 'تُضاف القيمة للفاتورة تلقائياً فور الضغط على "تم التسليم"'
                    : 'Added to the session bill automatically upon delivery'}
                </div>
              </div>
              <span style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: '20px', fontWeight: 800, color: 'var(--accent-cyan)' }}>
                {formatCurrency(totalAmount)}
              </span>
            </div>
          </div>

          <div
            style={{
              padding: '14px 18px',
              background: 'var(--bg-surface)',
              borderTop: '1px solid var(--border-default)',
              display: 'flex',
              gap: '10px',
              maxWidth: '720px',
              width: '100%',
              margin: '0 auto',
              flexShrink: 0,
            }}
          >
            <Button variant="ghost" onClick={() => setStep('select')} disabled={submitting} style={{ minHeight: '48px' }}>
              {language === 'ar' ? 'تعديل' : 'Edit'}
            </Button>
            <Button
              loading={submitting}
              disabled={cartLines.length === 0 || submitting}
              onClick={handleConfirm}
              style={{
                flex: 1,
                minHeight: '48px',
                fontSize: '15px',
                fontWeight: 800,
                background: 'linear-gradient(135deg, #22C55E, #16A34A)',
                borderColor: 'rgba(34, 197, 94, 0.5)',
                color: '#fff',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
              }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>send</span>
              {language === 'ar' ? 'تأكيد وإرسال للمطبخ' : 'Confirm & Send to Kitchen'}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

import { useState } from 'react';
import { Modal } from './ui/Modal';
import { Button } from './ui/Button';
import { Input } from './ui/Input';
import { useLanguage } from '../context/LanguageContext';
import { useToast } from '../context/ToastContext';
import { dataService } from '../services';
import { apiErrorMessage } from '../services/http';
import type { ProductCategory } from '../types';

const ICON_OPTIONS = [
  'restaurant',
  'local_cafe',
  'local_bar',
  'fastfood',
  'bakery_dining',
  'local_pizza',
  'icecream',
  'coffee',
  'lunch_dining',
  'ramen_dining',
  'cake',
  'local_drink',
];

const COLOR_OPTIONS = [
  '#FF7A00',
  '#00C2FF',
  '#8B5CF6',
  '#22C55E',
  '#F59E0B',
  '#EF4444',
  '#EC4899',
  '#14B8A6',
];

interface Props {
  open: boolean;
  categories: ProductCategory[];
  onClose: () => void;
  onChanged: () => void;
}

export function CategoryManagerModal({ open, categories, onClose, onChanged }: Props) {
  const { language, isRtl } = useLanguage();
  const { toast } = useToast();

  const [name, setName] = useState('');
  const [icon, setIcon] = useState('restaurant');
  const [color, setColor] = useState('#FF7A00');
  const [submitting, setSubmitting] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editIcon, setEditIcon] = useState('restaurant');
  const [editColor, setEditColor] = useState('#00C2FF');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteCat, setConfirmDeleteCat] = useState<ProductCategory | null>(null);

  const handleCreate = async () => {
    if (!name.trim()) return;
    setSubmitting(true);
    try {
      await dataService.createProductCategory({
        name: name.trim(),
        icon,
        color,
        is_active: true,
      });
      setName('');
      toast(language === 'ar' ? 'تم إضافة التصنيف بنجاح' : 'Category added', 'success');
      onChanged();
    } catch (err) {
      toast(apiErrorMessage(err, 'Could not add category'), 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const startEdit = (cat: ProductCategory) => {
    setEditingId(cat.id);
    setEditName(cat.name);
    setEditIcon(cat.icon || 'restaurant');
    setEditColor(cat.color || '#00C2FF');
  };

  const handleSaveEdit = async (id: string) => {
    if (!editName.trim()) return;
    setBusyId(id);
    try {
      await dataService.updateProductCategory(id, {
        name: editName.trim(),
        icon: editIcon,
        color: editColor,
      });
      setEditingId(null);
      toast(language === 'ar' ? 'تم تحديث التصنيف' : 'Category updated', 'success');
      onChanged();
    } catch (err) {
      toast(apiErrorMessage(err, 'Could not update category'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleActive = async (cat: ProductCategory) => {
    setBusyId(cat.id);
    try {
      await dataService.updateProductCategory(cat.id, { is_active: !cat.is_active });
      toast(
        !cat.is_active
          ? (language === 'ar' ? 'تم تفعيل التصنيف' : 'Category activated')
          : (language === 'ar' ? 'تم إخفاء التصنيف عن الويتر' : 'Category hidden from waiters'),
        'info'
      );
      onChanged();
    } catch (err) {
      toast(apiErrorMessage(err, 'Could not toggle category'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleMove = async (index: number, direction: -1 | 1) => {
    const targetIdx = index + direction;
    if (targetIdx < 0 || targetIdx >= categories.length) return;
    const copy = [...categories];
    const [moved] = copy.splice(index, 1);
    copy.splice(targetIdx, 0, moved);
    setBusyId(moved.id);
    try {
      await dataService.reorderProductCategories(
        copy.map((c, idx) => ({ id: c.id, sort_order: idx + 1 }))
      );
      onChanged();
    } catch (err) {
      toast(apiErrorMessage(err, 'Could not reorder categories'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const executeDelete = async (cat: ProductCategory) => {
    setBusyId(cat.id);
    try {
      await dataService.deleteProductCategory(cat.id);
      setConfirmDeleteCat(null);
      toast(language === 'ar' ? 'تم حذف التصنيف' : 'Category deleted', 'success');
      onChanged();
    } catch (err) {
      toast(apiErrorMessage(err, 'Could not delete category'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={language === 'ar' ? 'إدارة أقسام وتصنيفات المنتجات' : 'Manage Product Categories'}
      width={620}
      footer={
        <Button variant="ghost" onClick={onClose}>
          {language === 'ar' ? 'إغلاق' : 'Close'}
        </Button>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', textAlign: isRtl ? 'right' : 'left' }}>
        {/* Create New Category Card */}
        <div
          style={{
            padding: '16px',
            borderRadius: '12px',
            background: 'var(--bg-elevated)',
            border: '1px solid var(--border-default)',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px',
          }}
        >
          <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--accent-cyan)', display: 'flex', alignItems: 'center', gap: '6px' }}>
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>add_circle</span>
            {language === 'ar' ? 'إضافة قسم جديد' : 'Add New Category'}
          </div>

          <Input
            label={language === 'ar' ? 'اسم القسم (مثال: شيشة، حلويات، مشروبات ساخنة)' : 'Category Name (e.g. Desserts, Hot Drinks)'}
            placeholder={language === 'ar' ? 'أدخل اسم القسم...' : 'Enter category name...'}
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={40}
          />

          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-secondary)' }}>
              {language === 'ar' ? 'اختر الأيقونة' : 'Choose Icon'}
            </span>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
              {ICON_OPTIONS.map((ic) => {
                const selected = icon === ic;
                return (
                  <button
                    key={ic}
                    type="button"
                    onClick={() => setIcon(ic)}
                    style={{
                      width: '36px',
                      height: '36px',
                      borderRadius: '8px',
                      border: selected ? `1.5px solid ${color}` : '1px solid var(--border-default)',
                      background: selected ? `${color}22` : 'var(--bg-surface)',
                      color: selected ? color : 'var(--text-secondary)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                    }}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: '19px' }}>{ic}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-secondary)' }}>
                {language === 'ar' ? 'اللون:' : 'Color:'}
              </span>
              {COLOR_OPTIONS.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setColor(c)}
                  style={{
                    width: '22px',
                    height: '22px',
                    borderRadius: '50%',
                    background: c,
                    border: color === c ? '2px solid #fff' : '2px solid transparent',
                    boxShadow: color === c ? `0 0 0 2px ${c}` : 'none',
                    cursor: 'pointer',
                  }}
                />
              ))}
            </div>

            <Button loading={submitting} disabled={!name.trim()} onClick={handleCreate} style={{ minHeight: '36px' }}>
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>add</span>
              {language === 'ar' ? 'إضافة القسم' : 'Add Category'}
            </Button>
          </div>
        </div>

        {/* Existing Categories List */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)' }}>
            {language === 'ar' ? `الأقسام الحالية (${categories.length})` : `Existing Categories (${categories.length})`}
          </div>

          {categories.length === 0 ? (
            <div style={{ padding: '20px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '13px' }}>
              {language === 'ar' ? 'لا توجد أقسام بعد.' : 'No categories yet.'}
            </div>
          ) : (
            categories.map((cat, idx) => {
              const isEditing = editingId === cat.id;
              const catColor = cat.color || '#00C2FF';
              return (
                <div
                  key={cat.id}
                  style={{
                    padding: '12px 14px',
                    borderRadius: '10px',
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border-default)',
                    opacity: cat.is_active ? 1 : 0.65,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '10px',
                  }}
                >
                  {isEditing ? (
                    <>
                      <Input
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        maxLength={40}
                        placeholder={language === 'ar' ? 'اسم القسم' : 'Category name'}
                      />
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                        {ICON_OPTIONS.map((ic) => (
                          <button
                            key={ic}
                            type="button"
                            onClick={() => setEditIcon(ic)}
                            style={{
                              width: '32px',
                              height: '32px',
                              borderRadius: '7px',
                              border: editIcon === ic ? `1.5px solid ${editColor}` : '1px solid var(--border-default)',
                              background: editIcon === ic ? `${editColor}22` : 'var(--bg-elevated)',
                              color: editIcon === ic ? editColor : 'var(--text-secondary)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              cursor: 'pointer',
                            }}
                          >
                            <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>{ic}</span>
                          </button>
                        ))}
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                        <div style={{ display: 'flex', gap: '6px' }}>
                          {COLOR_OPTIONS.map((c) => (
                            <button
                              key={c}
                              type="button"
                              onClick={() => setEditColor(c)}
                              style={{
                                width: '20px',
                                height: '20px',
                                borderRadius: '50%',
                                background: c,
                                border: editColor === c ? '2px solid #fff' : '2px solid transparent',
                                cursor: 'pointer',
                              }}
                            />
                          ))}
                        </div>
                        <div style={{ display: 'flex', gap: '6px' }}>
                          <Button variant="ghost" onClick={() => setEditingId(null)} style={{ minHeight: '30px', fontSize: '12px', padding: '4px 10px' }}>
                            {language === 'ar' ? 'إلغاء' : 'Cancel'}
                          </Button>
                          <Button loading={busyId === cat.id} onClick={() => handleSaveEdit(cat.id)} style={{ minHeight: '30px', fontSize: '12px', padding: '4px 12px' }}>
                            {language === 'ar' ? 'حفظ' : 'Save'}
                          </Button>
                        </div>
                      </div>
                    </>
                  ) : (
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                        <div
                          style={{
                            width: '36px',
                            height: '36px',
                            borderRadius: '9px',
                            background: `${catColor}20`,
                            border: `1px solid ${catColor}45`,
                            color: catColor,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            flexShrink: 0,
                          }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>
                            {cat.icon || 'restaurant'}
                          </span>
                        </div>
                        <div>
                          <div style={{ fontSize: '14px', fontWeight: 700, color: 'var(--text-primary)', display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <span>{cat.name}</span>
                            {!cat.is_active && (
                              <span style={{ fontSize: '10px', padding: '2px 6px', borderRadius: '6px', background: 'rgba(239,68,68,0.12)', color: 'var(--accent-red)' }}>
                                {language === 'ar' ? 'مخفي' : 'Hidden'}
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                            {language === 'ar'
                              ? `${cat.product_count ?? 0} منتج`
                              : `${cat.product_count ?? 0} product${(cat.product_count ?? 0) === 1 ? '' : 's'}`}
                          </div>
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                        <button
                          type="button"
                          disabled={idx === 0 || busyId === cat.id}
                          onClick={() => handleMove(idx, -1)}
                          title={language === 'ar' ? 'تحريك لأعلى' : 'Move up'}
                          style={{
                            padding: '5px',
                            borderRadius: '6px',
                            border: '1px solid var(--border-default)',
                            background: 'transparent',
                            color: 'var(--text-secondary)',
                            cursor: idx === 0 ? 'not-allowed' : 'pointer',
                            opacity: idx === 0 ? 0.35 : 1,
                          }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>arrow_upward</span>
                        </button>
                        <button
                          type="button"
                          disabled={idx === categories.length - 1 || busyId === cat.id}
                          onClick={() => handleMove(idx, 1)}
                          title={language === 'ar' ? 'تحريك لأسفل' : 'Move down'}
                          style={{
                            padding: '5px',
                            borderRadius: '6px',
                            border: '1px solid var(--border-default)',
                            background: 'transparent',
                            color: 'var(--text-secondary)',
                            cursor: idx === categories.length - 1 ? 'not-allowed' : 'pointer',
                            opacity: idx === categories.length - 1 ? 0.35 : 1,
                          }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>arrow_downward</span>
                        </button>
                        <button
                          type="button"
                          disabled={busyId === cat.id}
                          onClick={() => handleToggleActive(cat)}
                          title={cat.is_active ? (language === 'ar' ? 'إخفاء عن الويتر' : 'Hide from waiter') : (language === 'ar' ? 'إظهار للويتر' : 'Show to waiter')}
                          style={{
                            padding: '5px',
                            borderRadius: '6px',
                            border: '1px solid var(--border-default)',
                            background: 'transparent',
                            color: cat.is_active ? 'var(--accent-green)' : 'var(--text-muted)',
                            cursor: 'pointer',
                          }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>
                            {cat.is_active ? 'visibility' : 'visibility_off'}
                          </span>
                        </button>
                        <button
                          type="button"
                          disabled={busyId === cat.id}
                          onClick={() => startEdit(cat)}
                          title={language === 'ar' ? 'تعديل' : 'Edit'}
                          style={{
                            padding: '5px',
                            borderRadius: '6px',
                            border: '1px solid var(--border-default)',
                            background: 'transparent',
                            color: 'var(--accent-cyan)',
                            cursor: 'pointer',
                          }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>edit</span>
                        </button>
                        <button
                          type="button"
                          disabled={busyId === cat.id}
                          onClick={() => setConfirmDeleteCat(cat)}
                          title={language === 'ar' ? 'حذف' : 'Delete'}
                          style={{
                            padding: '5px',
                            borderRadius: '6px',
                            border: '1px solid rgba(239,68,68,0.3)',
                            background: 'rgba(239,68,68,0.08)',
                            color: 'var(--accent-red)',
                            cursor: 'pointer',
                          }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>delete</span>
                        </button>
                      </div>
                    </div>
                  )}
                  {confirmDeleteCat?.id === cat.id && (
                    <div
                      style={{
                        padding: '10px 12px',
                        borderRadius: '8px',
                        background: 'rgba(239, 68, 68, 0.1)',
                        border: '1px solid rgba(239, 68, 68, 0.35)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '10px',
                        flexWrap: 'wrap',
                      }}
                    >
                      <span style={{ fontSize: '12px', color: 'var(--text-primary)' }}>
                        {language === 'ar'
                          ? (cat.product_count ?? 0) > 0
                            ? `حذف "${cat.name}"؟ سيصبح ${cat.product_count} منتج غير مصنف ولن يتم حذف أي منتج.`
                            : `تأكيد حذف تصنيف "${cat.name}"؟`
                          : (cat.product_count ?? 0) > 0
                            ? `Delete "${cat.name}"? ${cat.product_count} product(s) will become uncategorized.`
                            : `Confirm deleting "${cat.name}"?`}
                      </span>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <Button variant="ghost" onClick={() => setConfirmDeleteCat(null)} style={{ minHeight: '28px', padding: '2px 10px', fontSize: '11px' }}>
                          {language === 'ar' ? 'تراجع' : 'Cancel'}
                        </Button>
                        <Button variant="danger" loading={busyId === cat.id} onClick={() => executeDelete(cat)} style={{ minHeight: '28px', padding: '2px 10px', fontSize: '11px' }}>
                          {language === 'ar' ? 'تأكيد الحذف' : 'Delete'}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </Modal>
  );
}

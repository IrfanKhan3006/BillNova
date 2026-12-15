'use client';

import React, { useEffect, useState } from 'react';
import SidebarLayout from '../components/SidebarLayout';
import FeatureGate from '../components/FeatureGate';
import { api } from '../lib/api';
import { compressImage } from '../lib/imageUtils';
import { useAuthStore } from '../store/authStore';
import { parseNoteSections } from '../lib/noteSections';
import { saveElementAsPdf } from '../lib/savePdf';
import { partyLabels, patientSummary, GENDER_OPTIONS } from '../lib/labels';
import {
  buildBillLink,
  buildWhatsAppLink,
  buildWhatsAppMessage,
  toWhatsAppNumber,
} from '../lib/whatsappBill';
import {
  Plus,
  Trash2,
  Receipt,
  User,
  Package,
  Calendar,
  FileText,
  Printer,
  Download,
  CheckCircle,
  X,
  Sparkles,
  Wallet,
  Zap,
  AlertTriangle,
  Pencil,
  MessageCircle,
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { toast } from '../store/uiStore';
import { useSubscriptionStore } from '../store/subscriptionStore';

interface Customer {
  id: string;
  name: string;
  phone?: string;
  address?: string;
  gstin?: string;
  stateCode?: string;
}

interface Product {
  id: string;
  name: string;
  salesPrice: number;
  taxRate: number;
  unit: string;
  stock: number;
  hsnCode?: string;
  /** 'NONE' | 'BATCH' | 'SERIAL' -- decides what a line must carry. */
  trackingMode?: string;
  tracksExpiry?: boolean;
}

interface InvoiceItemInput {
  productId?: string;
  name: string;
  qty: number | string;
  price: number | string;
  taxRate: number | string;
  hsnCode?: string;

  // ─── Inventory dimensions ─────────────────────────────────────────────────
  // Asked for only when the chosen product is tracked. The API refuses a
  // batch-tracked line with no batch -- the lot can never be recovered
  // afterwards -- so the form has to be able to supply one.
  batchNumber?: string;
  serialNumber?: string;
  expiryDate?: string;

  // Custom size calculation fields
  useSizeCalc?: boolean;
  width?: string;
  height?: string;
  sizeUnit?: 'FT' | 'IN' | 'MTR';
  pricingUnit?: 'SQFT' | 'SQIN' | 'SQMTR' | 'RFT' | 'RMTR' | 'PCS';
  rate?: string;
  area?: number;
}

const isSizeUnit = (unit: string) => {
  const u = (unit || '').toUpperCase();
  return ['SQFT', 'SQIN', 'SQMTR', 'RFT', 'RMTR', 'FT', 'MTR', 'SFT', 'SQ FT', 'SQ.FT', 'SQ.IN', 'SQ.MTR', 'RUNNING FT', 'RUNNING FEET', 'RUNNING MTR'].includes(u);
};

const normalizePricingUnit = (unit: string): 'SQFT' | 'SQIN' | 'SQMTR' | 'RFT' | 'RMTR' | 'PCS' => {
  const u = (unit || '').toUpperCase();
  if (['SQFT', 'SFT', 'SQ FT', 'SQ.FT'].includes(u)) return 'SQFT';
  if (['SQIN', 'SQ.IN'].includes(u)) return 'SQIN';
  if (['SQMTR', 'SQ.MTR'].includes(u)) return 'SQMTR';
  if (['RFT', 'RUNNING FT', 'RUNNING FEET', 'FT'].includes(u)) return 'RFT';
  if (['RMTR', 'RUNNING MTR', 'MTR'].includes(u)) return 'RMTR';
  return 'PCS';
};

function calculateArea(width: number, height: number, sizeUnit: string, pricingUnit: string): number {
  if (!width || isNaN(width)) return 0;
  
  const upperPricing = pricingUnit.toUpperCase();
  const isRunning = ['RFT', 'RMTR', 'MTR', 'FT'].includes(upperPricing);
  const h = isRunning ? 1 : (height && !isNaN(height) ? height : 0);
  
  if (!isRunning && h === 0) return 0; // Area is 0 if 2D and height is not specified
  
  // Calculate raw product in size units
  const rawArea = isRunning ? width : (width * h);
  
  // Convert based on sizeUnit and pricingUnit
  if (sizeUnit === 'FT') {
    if (upperPricing === 'SQFT') return rawArea;
    if (upperPricing === 'SQIN') return rawArea * 144;
    if (upperPricing === 'SQMTR') return rawArea / 10.7639;
    if (upperPricing === 'RFT' || upperPricing === 'FT') return rawArea; // already feet
    if (upperPricing === 'RMTR' || upperPricing === 'MTR') return rawArea / 3.28084;
  }
  
  if (sizeUnit === 'IN') {
    if (upperPricing === 'SQFT') return rawArea / 144;
    if (upperPricing === 'SQIN') return rawArea;
    if (upperPricing === 'SQMTR') return rawArea / 1550.003;
    if (upperPricing === 'RFT' || upperPricing === 'FT') return rawArea / 12;
    if (upperPricing === 'RMTR' || upperPricing === 'MTR') return rawArea / 39.3701;
  }
  
  if (sizeUnit === 'MTR') {
    if (upperPricing === 'SQFT') return rawArea * 10.76391;
    if (upperPricing === 'SQIN') return rawArea * 1550.003;
    if (upperPricing === 'SQMTR') return rawArea;
    if (upperPricing === 'RFT' || upperPricing === 'FT') return rawArea * 3.28084;
    if (upperPricing === 'RMTR' || upperPricing === 'MTR') return rawArea; // already meters
  }
  
  return rawArea;
}

export default function BillingPage() {
  const { user, updateUserTenant } = useAuthStore();
  const { planStatus, openUpgradeModal, fetchPlanStatus } = useSubscriptionStore();
  const isTravel = (user as any)?.tenant?.businessType === 'SERVICES_TRAVEL';
  const L = partyLabels((user as any)?.tenant);
  const isClinicBiz = L.isClinic;
  // USER role can only create and print bills.
  const isUser = user?.role === 'USER';
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  
  // Selection states
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [notes, setNotes] = useState('');
  const [discountPercent, setDiscountPercent] = useState<string>('');
  const [date, setDate] = useState(new Date().toISOString().split('T')[0]);

  // Which shop is raising this bill (roadmap Phase 4). A business with no
  // branches never sees the field: the list comes back empty and the block
  // below renders nothing, so the single-shop form is exactly as it was.
  const [branches, setBranches] = useState<any[]>([]);
  const [branchId, setBranchId] = useState('');

  // Foreign currency (roadmap Phase 4). Defaults to rupees and stays
  // invisible until the user picks something else: the overwhelming majority
  // of bills are domestic and must not grow a rate field they have to think
  // about. The prices entered are then in the chosen currency, and the books
  // record the rupee figure at this rate.
  const [currencies, setCurrencies] = useState<any[]>([]);
  const [currency, setCurrency] = useState('INR');
  const [exchangeRate, setExchangeRate] = useState('');
  const [rateSource, setRateSource] = useState('CBIC');
  
  // Items array
  const [items, setItems] = useState<InvoiceItemInput[]>([
    { 
      name: '', 
      qty: 1, 
      price: 0, 
      taxRate: 0, 
      hsnCode: '',
      useSizeCalc: false,
      width: '',
      height: '',
      sizeUnit: 'FT',
      pricingUnit: 'PCS',
      rate: '',
      area: 0
    },
  ]);

  // Tax Mode: Intra-state (CGST + SGST) vs Inter-state (IGST)
  const [taxType, setTaxType] = useState<'INTRA' | 'INTER'>('INTRA');

  useEffect(() => {
    // Branches, and the one new bills default to. A failure is swallowed: a
    // team member who cannot list branches must still be able to bill, and
    // then the server applies the default branch itself.
    api
      .get('/currencies')
      .then((rows: any) => setCurrencies(Array.isArray(rows) ? rows : []))
      .catch(() => setCurrencies([]));

    api
      .get('/branches')
      .then((rows: any) => {
        const list = Array.isArray(rows) ? rows : [];
        setBranches(list);
        const fallback = list.find((b: any) => b.isDefault) ?? list[0];
        if (fallback) setBranchId(fallback.id);
      })
      .catch(() => setBranches([]));
  }, []);

  useEffect(() => {
    if (selectedCustomerId) {
      const cust = customers.find((c) => c.id === selectedCustomerId);
      const custState = cust?.stateCode || cust?.gstin?.slice(0, 2) || '';
      const myState = user?.tenant?.stateCode || user?.tenant?.gstin?.slice(0, 2) || '';
      if (custState && myState && custState !== myState) {
        setTaxType('INTER');
      } else {
        setTaxType('INTRA');
      }
    }
  }, [selectedCustomerId, customers, user]);

  const [showExtraFields, setShowExtraFields] = useState(false);
  const [extraFields, setExtraFields] = useState({
    doctorName: '',
    diagnosis: '',
    irn: '',
    ackNo: '',
    ackDate: '',
    consigneeName: '',
    consigneeAddress: '',
    consigneeGstin: '',
    consigneeState: '',
    deliveryNote: '',
    deliveryNoteDate: '',
    paymentTerms: '',
    supplierRef: '',
    otherReferences: '',
    buyersOrderNo: '',
    buyersOrderDate: '',
    despatchDocNo: '',
    despatchedThrough: '',
    destination: '',
    termsOfDelivery: '',
    vehicleNumber: '',
  });

  const [customBusinessName, setCustomBusinessName] = useState('');
  const [customBusinessAddress, setCustomBusinessAddress] = useState('');
  const [customBusinessPhone, setCustomBusinessPhone] = useState('');
  const [customBusinessGstin, setCustomBusinessGstin] = useState('');
  const [customLogoUrlPreview, setCustomLogoUrlPreview] = useState('');
  const [customHeaderUrlPreview, setCustomHeaderUrlPreview] = useState('');

  const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImage(file, 800, 800, 0.85);
      setCustomLogoUrlPreview(compressed);
    } catch {
      const reader = new FileReader();
      reader.onloadend = () => {
        setCustomLogoUrlPreview(reader.result as string);
      };
      reader.readAsDataURL(file);
    }
  };

  const handleHeaderUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImage(file, 1600, 600, 0.85);
      setCustomHeaderUrlPreview(compressed);
    } catch {
      const reader = new FileReader();
      reader.onloadend = () => {
        setCustomHeaderUrlPreview(reader.result as string);
      };
      reader.readAsDataURL(file);
    }
  };

  const handleExtraFieldsChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const { name, value } = e.target;
    setExtraFields((prev) => ({
      ...prev,
      [name]: value,
    }));
  };

  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [createdInvoice, setCreatedInvoice] = useState<any | null>(null);

  // Payment / Advance Collection States
  const [paymentType, setPaymentType] = useState<'UNPAID' | 'ADVANCE' | 'PAID'>('UNPAID');
  const [advanceAmount, setAdvanceAmount] = useState<string | number>('');
  const [paymentMethod, setPaymentMethod] = useState('CASH');
  const [paymentReference, setPaymentReference] = useState('');
  const [paymentNotes, setPaymentNotes] = useState('');

  // Quick Balance Settlement Modal States
  const [showSettleModal, setShowSettleModal] = useState(false);
  const [settleAmount, setSettleAmount] = useState<string | number>('');
  const [settleDate, setSettleDate] = useState(new Date().toISOString().split('T')[0]);
  const [settleMethod, setSettleMethod] = useState('CASH');
  const [settleRef, setSettleRef] = useState('');
  const [settling, setSettling] = useState(false);
  const [editingInvoiceId, setEditingInvoiceId] = useState<string | null>(null);
  const [editingInvoiceNumber, setEditingInvoiceNumber] = useState<string>('');
  const [editingIsAdvance, setEditingIsAdvance] = useState<boolean>(true);
  const [editingAdvancePaid, setEditingAdvancePaid] = useState<number>(0);
  const [editingPaymentsHistory, setEditingPaymentsHistory] = useState<any[]>([]);
  const [additionalAdvanceAmount, setAdditionalAdvanceAmount] = useState<string>('');
  const [additionalAdvanceDate, setAdditionalAdvanceDate] = useState<string>(
    new Date().toISOString().split('T')[0]
  );
  const [additionalPaymentMethod, setAdditionalPaymentMethod] = useState<string>('CASH');
  const [additionalPaymentRef, setAdditionalPaymentRef] = useState<string>('');
  const [additionalPaymentNotes, setAdditionalPaymentNotes] = useState<string>('');

  // Quick Add Modal States
  const [showCustomerModal, setShowCustomerModal] = useState(false);
  const [showProductModal, setShowProductModal] = useState(false);
  const [activeProductItemIndex, setActiveProductItemIndex] = useState<number | null>(null);
  
  const [custForm, setCustForm] = useState({
    name: '',
    phone: '',
    email: '',
    address: '',
    gstin: '',
  });
  const [custGstLoading, setCustGstLoading] = useState(false);
  const [custSaving, setCustSaving] = useState(false);

  const [prodForm, setProdForm] = useState({
    name: '',
    salesPrice: 0,
    purchasePrice: 0,
    taxRate: 0,
    unit: 'PCS',
    stock: 0,
    hsnCode: '',
  });
  const [prodSaving, setProdSaving] = useState(false);

  // Quick Add Customer Handler
  const handleSaveCustomer = async () => {
    if (!custForm.name.trim()) {
      toast.error('Customer Name is required!');
      return;
    }
    try {
      setCustSaving(true);
      const res = await api.post('/customers', custForm);
      setCustomers((prev) => [...prev, res]);
      setSelectedCustomerId(res.id);
      setShowCustomerModal(false);
      setCustForm({ name: '', phone: '', email: '', address: '', gstin: '' });
      toast.success(`Customer "${res.name}" added successfully!`);
    } catch (err: any) {
      toast.error(err.message || 'Failed to create customer.');
    } finally {
      setCustSaving(false);
    }
  };

  // Quick Add Customer GST Fetch
  const handleCustGstSearch = async () => {
    if (!custForm.gstin || custForm.gstin.trim().length !== 15) {
      toast.error('Please enter a valid 15-character GSTIN!');
      return;
    }
    try {
      setCustGstLoading(true);
      const res = await api.get(`/business/gst-fetch/${custForm.gstin.trim()}`);
      setCustForm((prev) => ({
        ...prev,
        name: res.name || prev.name,
        address: res.address || prev.address,
        email: res.email || prev.email,
        phone: res.phone || prev.phone,
      }));
      toast.success('Customer details auto-fetched from GSTIN!');
    } catch (err: any) {
      toast.error(err.message || 'Failed to fetch GSTIN details.');
    } finally {
      setCustGstLoading(false);
    }
  };

  // Quick Add Product Handler
  const handleSaveProduct = async () => {
    if (!prodForm.name.trim()) {
      toast.error(isTravel ? 'Package / Service Name is required!' : 'Product Name is required!');
      return;
    }
    try {
      setProdSaving(true);
      const payload: any = {
        name: prodForm.name.trim(),
        salesPrice: Number(prodForm.salesPrice) || 0,
        purchasePrice: Number(prodForm.purchasePrice) || 0,
        taxRate: Number(prodForm.taxRate) || 0,
        unit: prodForm.unit || 'PCS',
        stock: Number(prodForm.stock) || 0,
        hsnCode: prodForm.hsnCode?.trim() || undefined,
      };
      const res = await api.post('/products', payload);
      setProducts((prev) => [...prev, res]);

      if (activeProductItemIndex !== null) {
        const isSize = isSizeUnit(res.unit);
        const pricingUnit = normalizePricingUnit(res.unit);
        setItems((prev) => {
          const copy = [...prev];
          copy[activeProductItemIndex] = {
            productId: res.id,
            name: res.name,
            qty: 1,
            price: isSize ? 0 : res.salesPrice,
            taxRate: res.taxRate,
            hsnCode: res.hsnCode || '',
            
            useSizeCalc: isSize,
            width: '',
            height: '',
            sizeUnit: 'FT',
            pricingUnit,
            rate: isSize ? String(res.salesPrice) : '',
            area: 0,
          };
          return copy;
        });
      }

      setShowProductModal(false);
      setProdForm({
        name: '',
        salesPrice: 0,
        purchasePrice: 0,
        taxRate: 0,
        unit: 'PCS',
        stock: 0,
        hsnCode: '',
      });
      setActiveProductItemIndex(null);
      toast.success(isTravel ? 'Tour package added successfully!' : 'Product added successfully!');
    } catch (err: any) {
      toast.error(err.message || 'Failed to create product.');
    } finally {
      setProdSaving(false);
    }
  };
  // Template Select Modal States
  const [showTemplateModal, setShowTemplateModal] = useState(false);
  const [selectedTemplate, setSelectedTemplate] = useState('');
  const [savingTemplate, setSavingTemplate] = useState(false);

  const handleSaveTemplate = async () => {
    try {
      setSavingTemplate(true);
      const res = await api.patch('/business', {
        invoiceTemplate: selectedTemplate,
      });
      updateUserTenant({
        invoiceTemplate: res.invoiceTemplate,
      });
      setShowTemplateModal(false);
      toast.success('Invoice template updated successfully!');
    } catch (err: any) {
      toast.error(err.message || 'Failed to update template.');
    } finally {
      setSavingTemplate(false);
    }
  };

  useEffect(() => {
    if (user?.tenant) {
      setCustomBusinessName(user.tenant.name || '');
      setCustomBusinessAddress(user.tenant.address || '');
      setCustomBusinessPhone(user.tenant.phone || '');
      setCustomBusinessGstin(user.tenant.gstin || '');
    }
  }, [user]);

  // Notes on new bills always come from Business Settings (no per-bill input).
  // Bills opened for edit/clone keep their own notes.
  const defaultNotes = user?.tenant?.defaultNotes || '';
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('editInvoiceId') || params.get('cloneInvoiceId')) return;
    setNotes(defaultNotes);
  }, [defaultNotes]);


  useEffect(() => {
    async function loadData() {
      try {
        const [custData, prodData] = await Promise.all([
          api.get('/customers'),
          api.get('/products'),
        ]);
        setCustomers(custData);
        setProducts(prodData);
        if (custData.length > 0) {
          setSelectedCustomerId(custData[0].id);
        }

        // Check for invoiceId, cloneInvoiceId, or editInvoiceId in search params
        if (typeof window !== 'undefined') {
          const urlParams = new URLSearchParams(window.location.search);
          const invoiceId = urlParams.get('invoiceId');
          const cloneInvoiceId = urlParams.get('cloneInvoiceId');
          const editInvoiceId = urlParams.get('editInvoiceId');

          if (editInvoiceId) {
            const inv = await api.get(`/invoices/${editInvoiceId}`);
            setEditingInvoiceId(inv.id);
            setEditingInvoiceNumber(inv.invoiceNumber);
            setEditingIsAdvance(Boolean(inv.isAdvance));
            setEditingAdvancePaid(Number(inv.amountPaid || 0));
            setEditingPaymentsHistory(inv.payments || []);
            setSelectedCustomerId(inv.customerId);
            setNotes(inv.notes || '');
            if (inv.date) {
              setDate(new Date(inv.date).toISOString().split('T')[0]);
            }
            setDiscountPercent(inv.items?.[0]?.discountRate ? String(inv.items[0].discountRate) : '');
            if (inv.items && inv.items.length > 0) {
              setItems(
                inv.items.map((it: any) => ({
                  productId: it.productId || '',
                  name: it.name || '',
                  qty: it.qty,
                  price: it.price,
                  taxRate: it.taxRate,
                  hsnCode: it.hsnCode || '',
                  useSizeCalc: false,
                  width: '',
                  height: '',
                  sizeUnit: 'FT',
                  pricingUnit: 'PCS',
                  rate: '',
                  area: 0,
                }))
              );
            }
            setPaymentType('ADVANCE');
            setAdvanceAmount('');
            setCreatedInvoice(null);
          } else if (invoiceId) {
            const fullInvoice = await api.get(`/invoices/${invoiceId}`);
            setCreatedInvoice(fullInvoice);
          } else if (cloneInvoiceId) {
            const fullInvoice = await api.get(`/invoices/${cloneInvoiceId}`);
            setSelectedCustomerId(fullInvoice.customerId);
            setNotes(fullInvoice.notes || '');
            setDiscountPercent(fullInvoice.items?.[0]?.discountRate ? String(fullInvoice.items[0].discountRate) : '');
            if (fullInvoice.items && fullInvoice.items.length > 0) {
              setItems(fullInvoice.items.map((it: any) => ({
                productId: it.productId || '',
                name: it.name || '',
                qty: it.qty,
                price: it.price,
                taxRate: it.taxRate,
                hsnCode: it.hsnCode || '',
                useSizeCalc: false,
                width: '',
                height: '',
                sizeUnit: 'FT',
                pricingUnit: 'PCS',
                rate: '',
                area: 0
              })));
            }
            setExtraFields({
              irn: fullInvoice.irn || '',
              ackNo: fullInvoice.ackNo || '',
              ackDate: fullInvoice.ackDate || '',
              doctorName: fullInvoice.doctorName || '',
              diagnosis: fullInvoice.diagnosis || '',
              consigneeName: fullInvoice.consigneeName || '',
              consigneeAddress: fullInvoice.consigneeAddress || '',
              consigneeGstin: fullInvoice.consigneeGstin || '',
              consigneeState: fullInvoice.consigneeState || '',
              deliveryNote: fullInvoice.deliveryNote || '',
              deliveryNoteDate: fullInvoice.deliveryNoteDate || '',
              paymentTerms: fullInvoice.paymentTerms || '',
              supplierRef: fullInvoice.supplierRef || '',
              otherReferences: fullInvoice.otherReferences || '',
              buyersOrderNo: fullInvoice.buyersOrderNo || '',
              buyersOrderDate: fullInvoice.buyersOrderDate || '',
              despatchDocNo: fullInvoice.despatchDocNo || '',
              despatchedThrough: fullInvoice.despatchedThrough || '',
              destination: fullInvoice.destination || '',
              termsOfDelivery: fullInvoice.termsOfDelivery || '',
              vehicleNumber: fullInvoice.vehicleNumber || '',
            });
          } else {
            // Opened from an appointment's "Create Bill": prefill the customer
            // and put the booked service in as the first line item.
            const prefillCustomerId = urlParams.get('customerId');
            const prefillItemName = urlParams.get('itemName');
            if (prefillCustomerId) setSelectedCustomerId(prefillCustomerId);
            if (prefillItemName) {
              setItems((prev) => [
                { ...prev[0], name: prefillItemName },
                ...prev.slice(1),
              ]);
            }
          }
        }
      } catch (err) {
        console.error('Failed to load data', err);
      } finally {
        setLoading(false);
      }
    }
    loadData();
  }, []);

  const handleProductSelect = (index: number, productId: string) => {
    const prod = products.find((p) => p.id === productId);
    if (!prod) return;

    const isSize = isSizeUnit(prod.unit);
    const pricingUnit = normalizePricingUnit(prod.unit);

    setItems((prev) => {
      const copy = [...prev];
      copy[index] = {
        productId: prod.id,
        name: prod.name,
        qty: 1,
        price: isSize ? 0 : prod.salesPrice,
        taxRate: prod.taxRate,
        hsnCode: prod.hsnCode || '',
        
        useSizeCalc: isSize,
        width: '',
        height: '',
        sizeUnit: 'FT',
        pricingUnit,
        rate: isSize ? String(prod.salesPrice) : '',
        area: 0,
      };
      return copy;
    });
  };

  const handleItemChange = (index: number, field: keyof InvoiceItemInput, value: any) => {
    setItems((prev) => {
      const copy = [...prev];
      const item = {
        ...copy[index],
        [field]: value,
      };

      // If we are updating a size-related field, we should recalculate
      if (
        [
          'width',
          'height',
          'sizeUnit',
          'pricingUnit',
          'rate',
          'useSizeCalc',
        ].includes(field as string) ||
        (field === 'name' && !item.productId)
      ) {
        if (item.useSizeCalc) {
          const w = parseFloat(item.width as string) || 0;
          const h = parseFloat(item.height as string) || 0;
          const rateVal = parseFloat(item.rate as string) || 0;
          const sizeUnitVal = item.sizeUnit || 'FT';
          const pricingUnitVal = item.pricingUnit || 'SQFT';

          // Calculate area using our helper
          const area = calculateArea(w, h, sizeUnitVal, pricingUnitVal);
          item.area = area;

          // Calculate unit price
          const unitPrice = area * rateVal;
          item.price = unitPrice > 0 ? Number(unitPrice.toFixed(2)) : 0;

          // Auto-generate name suffix
          const baseName = products.find((p) => p.id === item.productId)?.name || item.name.split(' (')[0] || 'Item';
          if (w > 0) {
            const isRunning = ['RFT', 'RMTR', 'MTR', 'FT'].includes(pricingUnitVal.toUpperCase());
            const sizeDesc = isRunning || h === 0 ? `${w}` : `${w}x${h}`;
            const unitLabel = sizeUnitVal.toLowerCase();
            const areaLabel = pricingUnitVal.toLowerCase();
            item.name = `${baseName} (${sizeDesc} ${unitLabel} = ${area.toFixed(2)} ${areaLabel})`;
          } else {
            item.name = baseName;
          }
        } else if (field === 'useSizeCalc' && !value) {
          // If turned off, restore default sales price and base name
          const prod = products.find((p) => p.id === item.productId);
          if (prod) {
            item.name = prod.name;
            item.price = prod.salesPrice;
          }
        }
      }

      copy[index] = item;
      return copy;
    });
  };

  const addNewItem = () => {
    setItems((prev) => [
      ...prev,
      { 
        name: '', 
        qty: 1, 
        price: 0, 
        taxRate: 0, 
        hsnCode: '',
        useSizeCalc: false,
        width: '',
        height: '',
        sizeUnit: 'FT',
        pricingUnit: 'PCS',
        rate: '',
        area: 0
      },
    ]);
  };

  const removeItem = (index: number) => {
    if (items.length === 1) return;
    setItems((prev) => prev.filter((_, idx) => idx !== index));
  };

  // Calculations
  const calculateInvoiceSummary = () => {
    let grossTotal = 0;
    let discountAmount = 0;
    let subTotal = 0;
    let taxAmount = 0;
    const discRate = Math.min(100, Math.max(0, parseFloat(discountPercent) || 0));

    items.forEach((item) => {
      const price = parseFloat(item.price as string) || 0;
      const qty = parseFloat(item.qty as string) || 0;
      const taxRate = parseFloat(item.taxRate as string) || 0;

      const itemGross = price * qty;
      const itemDiscount = itemGross * (discRate / 100);
      const itemSubTotal = itemGross - itemDiscount;
      const itemTaxAmount = itemSubTotal * (taxRate / 100);

      grossTotal += itemGross;
      discountAmount += itemDiscount;
      subTotal += itemSubTotal;
      taxAmount += itemTaxAmount;
    });

    // Round off to nearest rupee (< 50 paise down, >= 50 paise up)
    const exactTotal = subTotal + taxAmount;
    const totalAmount = Math.round(exactTotal);
    const roundOff = totalAmount - exactTotal;

    return {
      grossTotal,
      discountRate: discRate,
      discountAmount,
      subTotal,
      taxAmount,
      roundOff,
      totalAmount,
    };
  };

  const summary = calculateInvoiceSummary();

  const handleGenerateInvoice = async () => {
    if (!selectedCustomerId) {
      toast.error('Please select a customer first!');
      return;
    }

    const filteredItems = items.filter((item) => item.name.trim() !== '');
    if (filteredItems.length === 0) {
      toast.error(isTravel ? 'Add at least one package / service!' : 'Add at least one product!');
      return;
    }

    // If we are currently editing an existing bill (e.g. advance bill items update or adding advance)
    if (editingInvoiceId) {
      const addAmt = parseFloat(additionalAdvanceAmount);
      const remainingDue = Math.max(0, summary.totalAmount - editingAdvancePaid);

      if (!isNaN(addAmt) && addAmt < 0) {
        toast.error('Additional advance amount cannot be negative!');
        return;
      }

      if (!isNaN(addAmt) && addAmt > remainingDue) {
        toast.error(`Additional advance cannot exceed remaining balance of ${formatCurrency(remainingDue)}!`);
        return;
      }

      try {
        setSubmitting(true);
        const patchData: any = {
          items: filteredItems.map((item) => ({
            productId: item.productId || undefined,
            name: item.name,
            qty: parseFloat(item.qty as string) || 0,
            price: parseFloat(item.price as string) || 0,
            taxRate: parseFloat(item.taxRate as string) || 0,
            hsnCode: item.hsnCode || undefined,
            discountRate: summary.discountRate,
            batchNumber: item.batchNumber || undefined,
            serialNumber: item.serialNumber || undefined,
            expiryDate: item.expiryDate
              ? new Date(item.expiryDate).toISOString()
              : undefined,
          })),
          notes,
          date,
        };

        if (!isNaN(addAmt) && addAmt > 0) {
          patchData.newAdvanceAmount = addAmt;
          patchData.advanceDate = additionalAdvanceDate;
          patchData.advanceMethod = additionalPaymentMethod;
          patchData.advanceReference = additionalPaymentRef;
          patchData.advanceNotes = additionalPaymentNotes;
        }

        await api.patch(`/invoices/${editingInvoiceId}`, patchData);

        const fullInvoice = await api.get(`/invoices/${editingInvoiceId}`);
        setEditingInvoiceId(null);
        setEditingInvoiceNumber('');
        setEditingAdvancePaid(0);
        setEditingPaymentsHistory([]);
        setAdditionalAdvanceAmount('');
        setCreatedInvoice(fullInvoice);

        if (fullInvoice.advanceConverted || fullInvoice.convertedFromAdvanceNumber) {
          toast.success(
            `Bill fully settled! Automatically converted to regular Tax Invoice #${fullInvoice.invoiceNumber}`
          );
        } else {
          toast.success(`${editingIsAdvance ? 'Advance Bill' : 'Invoice'} #${fullInvoice.invoiceNumber} updated successfully!`);
        }
      } catch (err: any) {
        toast.error(err.message || 'Failed to update bill');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const totalGrand = summary.totalAmount;
    let finalPaid = 0;
    if (paymentType === 'PAID') {
      finalPaid = totalGrand;
    } else if (paymentType === 'ADVANCE') {
      const adv = parseFloat(advanceAmount as string) || 0;
      if (adv <= 0) {
        toast.error('Please enter an advance amount greater than 0!');
        return;
      }
      if (adv > totalGrand) {
        toast.error(`Advance cannot be greater than Grand Total (${formatCurrency(totalGrand)})!`);
        return;
      }
      finalPaid = adv;
    }

    // 0. Pro-Level Subscription / 7-Bill Limit Gate Check
    if (user?.role !== 'SUPER_ADMIN' && planStatus?.isLimitReached) {
      openUpgradeModal('Free trial limit of 7 bills reached. Please select our Basic Plan to generate this bill.');
      return;
    }

    try {
      setSubmitting(true);
      const cleanedExtra = Object.entries(extraFields).reduce((acc, [key, val]) => {
        acc[key] = val.trim() === '' ? null : val;
        return acc;
      }, {} as any);

      const res = await api.post('/invoices', {
        customerId: selectedCustomerId,
        ...(branchId ? { branchId } : {}),
        ...(currency !== 'INR'
          ? {
              currency,
              exchangeRate: parseFloat(exchangeRate),
              rateSource,
            }
          : {}),
        items: filteredItems.map((item) => ({
          productId: item.productId || undefined,
          name: item.name,
          qty: parseFloat(item.qty as string) || 0,
          price: parseFloat(item.price as string) || 0,
          taxRate: parseFloat(item.taxRate as string) || 0,
          hsnCode: item.hsnCode || undefined,
          discountRate: summary.discountRate,
          batchNumber: item.batchNumber || undefined,
          serialNumber: item.serialNumber || undefined,
          expiryDate: item.expiryDate
            ? new Date(item.expiryDate).toISOString()
            : undefined,
        })),
        date,
        notes,
        isAdvance: paymentType === 'ADVANCE',
        amountPaid: finalPaid,
        advanceAmount: finalPaid,
        paymentMethod: finalPaid > 0 ? paymentMethod : undefined,
        paymentReference: finalPaid > 0 && paymentReference ? paymentReference : undefined,
        paymentNotes: finalPaid > 0 && paymentNotes ? paymentNotes : undefined,
        ...cleanedExtra,
      });
      // Fetch full details (with populated items/customer details) for printing
      const fullInvoice = await api.get(`/invoices/${res.id}`);
      setCreatedInvoice(fullInvoice);
      fetchPlanStatus(); // Refresh plan usage metrics in real-time
      if (paymentType === 'ADVANCE' || (finalPaid > 0 && finalPaid < totalGrand)) {
        toast.success(`Advance Bill ${res.invoiceNumber || ''} created! ₹${finalPaid} collected, ₹${res.amountDue || (totalGrand - finalPaid)} pending.`);
      } else if (finalPaid >= totalGrand && totalGrand > 0) {
        toast.success(`Invoice ${res.invoiceNumber || ''} created & marked Completed (Fully Paid)!`);
      } else {
        toast.success(`Invoice ${res.invoiceNumber || ''} generated successfully!`);
      }
    } catch (err: any) {
      toast.error(err.message || 'Failed to create invoice.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSettleRemaining = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!createdInvoice) return;
    const amountToPay = parseFloat(settleAmount as string) || 0;
    if (amountToPay <= 0) {
      toast.error('Please enter a valid amount!');
      return;
    }

    try {
      setSettling(true);
      const pCount = (createdInvoice.payments?.length || 0) + 1;
      const ordinal =
        pCount === 1
          ? '1st Advance'
          : pCount === 2
          ? '2nd Advance'
          : pCount === 3
          ? '3rd Advance'
          : `${pCount}th Advance`;

      const paymentNote = settleRef
        ? `${ordinal} payment - Ref: ${settleRef}`
        : `${ordinal} payment received`;

      await api.post('/payments', {
        customerId: createdInvoice.customerId,
        invoiceId: createdInvoice.id,
        amount: amountToPay,
        date: settleDate ? new Date(settleDate).toISOString() : new Date().toISOString(),
        method: settleMethod,
        referenceNo: settleRef || undefined,
        notes: paymentNote,
      });

      // Refresh invoice to show updated amountPaid, amountDue, and payments history
      const updated = await api.get(`/invoices/${createdInvoice.id}`);
      setShowSettleModal(false);
      setSettleAmount('');
      setSettleRef('');

      if (updated.status === 'PAID') {
        if (updated.convertedInvoiceId) {
          // Advance bill was settled and automatically converted to a new Final Tax Bill!
          const finalInvoice = await api.get(`/invoices/${updated.convertedInvoiceId}`);
          setCreatedInvoice(finalInvoice);
          toast.success(
            `🎉 Advance Bill ${updated.invoiceNumber} fully settled! Final Tax Bill ${finalInvoice.invoiceNumber} has been automatically generated!`,
            6000
          );
        } else {
          setCreatedInvoice(updated);
          toast.success(`Full payment settled! Invoice ${updated.invoiceNumber} is now COMPLETED.`);
        }
      } else {
        setCreatedInvoice(updated);
        toast.success(`New advance entry of ₹${amountToPay} recorded! Remaining balance: ₹${updated.amountDue}`);
      }
    } catch (err: any) {
      toast.error(err.message || 'Failed to record advance payment.');
    } finally {
      setSettling(false);
    }
  };

  const handleEditAdvanceBill = (inv: any) => {
    setEditingInvoiceId(inv.id);
    setEditingInvoiceNumber(inv.invoiceNumber);
    setEditingIsAdvance(Boolean(inv.isAdvance));
    setEditingAdvancePaid(Number(inv.amountPaid || 0));
    setEditingPaymentsHistory(inv.payments || []);
    setSelectedCustomerId(inv.customerId);
    setNotes(inv.notes || '');
    setDiscountPercent(inv.items?.[0]?.discountRate ? String(inv.items[0].discountRate) : '');
    if (inv.date) {
      setDate(new Date(inv.date).toISOString().split('T')[0]);
    }
    if (inv.items && inv.items.length > 0) {
      setItems(
        inv.items.map((it: any) => ({
          productId: it.productId || '',
          name: it.name || '',
          qty: it.qty,
          price: it.price,
          taxRate: it.taxRate,
          hsnCode: it.hsnCode || '',
          useSizeCalc: false,
          width: '',
          height: '',
          sizeUnit: 'FT',
          pricingUnit: 'PCS',
          rate: '',
          area: 0,
        }))
      );
    }
    setPaymentType('ADVANCE');
    setAdvanceAmount('');
    setCreatedInvoice(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const resetBilling = () => {
    setCreatedInvoice(null);
    setEditingInvoiceId(null);
    setEditingInvoiceNumber('');
    setEditingAdvancePaid(0);
    setEditingPaymentsHistory([]);
    setAdditionalAdvanceAmount('');
    setPaymentType('UNPAID');
    setAdvanceAmount('');
    setPaymentMethod('CASH');
    setPaymentReference('');
    setPaymentNotes('');
    setShowSettleModal(false);
    setNotes(defaultNotes);
    setDiscountPercent('');
    setItems([
      { 
        name: '', 
        qty: 1, 
        price: 0, 
        taxRate: 0, 
        hsnCode: '',
        useSizeCalc: false,
        width: '',
        height: '',
        sizeUnit: 'FT',
        pricingUnit: 'PCS',
        rate: '',
        area: 0
      },
    ]);
    setExtraFields({
      doctorName: '',
      diagnosis: '',
      irn: '',
      ackNo: '',
      ackDate: '',
      consigneeName: '',
      consigneeAddress: '',
      consigneeGstin: '',
      consigneeState: '',
      deliveryNote: '',
      deliveryNoteDate: '',
      paymentTerms: '',
      supplierRef: '',
      otherReferences: '',
      buyersOrderNo: '',
      buyersOrderDate: '',
      despatchDocNo: '',
      despatchedThrough: '',
      destination: '',
      termsOfDelivery: '',
      vehicleNumber: '',
    });
    if (typeof window !== 'undefined') {
      window.history.replaceState({}, '', window.location.pathname);
    }
  };

  // A bill raised from an appointment marks that appointment as billed, so the
  // Appointments list shows it was settled. A failure here must not break the
  // bill that was already created.
  useEffect(() => {
    if (!createdInvoice || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const appointmentId = params.get('appointmentId');
    if (!appointmentId) return;
    params.delete('appointmentId');
    const qs = params.toString();
    window.history.replaceState({}, '', window.location.pathname + (qs ? `?${qs}` : ''));
    api
      .patch(`/appointments/${appointmentId}`, {
        invoiceId: createdInvoice.id,
        status: 'COMPLETED',
      })
      .catch((e) => console.error('Could not mark the appointment as billed:', e));
  }, [createdInvoice]);

  const handlePrint = () => {
    window.print();
  };

  const [savingPdf, setSavingPdf] = useState(false);
  const handleSavePdf = async () => {
    const sheet = document.querySelector('.print-invoice-sheet') as HTMLElement | null;
    if (!sheet || !createdInvoice) return;
    setSavingPdf(true);
    try {
      const name = await saveElementAsPdf(sheet, String(createdInvoice.invoiceNumber || 'invoice'));
      toast.success(`Bill saved as ${name}.pdf`);
    } catch (e) {
      console.error(e);
      toast.error('Failed to save bill');
    } finally {
      setSavingPdf(false);
    }
  };

  const [sendingWhatsApp, setSendingWhatsApp] = useState(false);
  const handleSendWhatsApp = async () => {
    if (!createdInvoice) return;

    const phone = toWhatsAppNumber(createdInvoice.customer?.phone);
    if (!phone) {
      toast.error(
        createdInvoice.customer?.phone
          ? 'This customer\'s phone number is not valid. Fix it on the Customers page.'
          : 'This customer has no phone number saved. Add one first.',
      );
      return;
    }

    setSendingWhatsApp(true);
    try {
      // Public bill link — generated on demand so older bills work too.
      let billLink: string | null = null;
      try {
        const { shareToken } = await api.get(`/invoices/${createdInvoice.id}/share`);
        billLink = buildBillLink(shareToken);
      } catch (e) {
        console.error('Could not create the public bill link:', e);
      }

      const message = buildWhatsAppMessage({
        customerName: createdInvoice.customer?.name,
        businessName: user?.tenant?.name,
        businessPhone: user?.tenant?.phone,
        invoiceNumber: createdInvoice.invoiceNumber,
        totalAmount: createdInvoice.totalAmount,
        amountDue: createdInvoice.amountDue,
        billLink,
        googleReviewUrl: user?.tenant?.googleReviewUrl,
        template: user?.tenant?.whatsappTemplate,
      });

      window.open(buildWhatsAppLink(phone, message), '_blank', 'noopener,noreferrer');
    } finally {
      setSendingWhatsApp(false);
    }
  };

  // Opened from a list's download icon (?invoiceId=..&download=1): save the PDF once rendered
  useEffect(() => {
    if (!createdInvoice || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('download') !== '1') return;
    params.delete('download');
    const qs = params.toString();
    window.history.replaceState({}, '', window.location.pathname + (qs ? `?${qs}` : ''));
    const t = setTimeout(() => { handleSavePdf(); }, 600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createdInvoice]);

  const formatCurrency = (val: number) => {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
    }).format(Number(val) || 0);
  };

  const renderTemplateModal = () => {
    if (!showTemplateModal) return null;
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
        <div className="w-full max-w-2xl rounded-2xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl relative">
          <button
            onClick={() => setShowTemplateModal(false)}
            className="absolute right-4 top-4 p-1 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-white transition"
          >
            <X className="h-5 w-5" />
          </button>
          <h3 className="text-xl font-extrabold text-white mb-1">Select Invoice Template</h3>
          <p className="text-zinc-400 text-xs mb-6">Choose a template style to instantly customize your print invoice layout.</p>
          
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4 mb-6">
            {/* Classic Template Card */}
            <button
              type="button"
              onClick={() => setSelectedTemplate('CLASSIC')}
              className={`group text-left p-4 rounded-xl border transition flex flex-col justify-between h-48 ${selectedTemplate === 'CLASSIC' ? 'border-emerald-500 bg-emerald-500/5' : 'border-zinc-800 bg-zinc-950/40 hover:border-zinc-700'}`}
            >
              <div>
                <div className="flex justify-between items-center mb-2">
                  <span className="text-sm font-bold text-white">Classic Minimal</span>
                  {selectedTemplate === 'CLASSIC' && <div className="h-2 w-2 rounded-full bg-emerald-500" />}
                </div>
                <span className="text-[11px] text-zinc-400 leading-relaxed block">Clean, traditional corporate look with monochrome lines and margins.</span>
              </div>
              {/* Visual Preview Swatch */}
              <div className="w-full h-12 rounded-lg bg-zinc-900 border border-zinc-800 p-1.5 flex flex-col justify-between gap-1 mt-3">
                <div className="h-1.5 w-1/2 bg-zinc-700 rounded-sm" />
                <div className="h-1 w-full bg-zinc-850 rounded-sm" />
                <div className="flex justify-between items-center mt-1">
                  <div className="h-1 w-1/4 bg-zinc-800 rounded-sm" />
                  <div className="h-2 w-8 bg-zinc-700 rounded-sm" />
                </div>
              </div>
            </button>

            {/* Modern Emerald Template Card */}
            <button
              type="button"
              onClick={() => setSelectedTemplate('MODERN_EMERALD')}
              className={`group text-left p-4 rounded-xl border transition flex flex-col justify-between h-48 ${selectedTemplate === 'MODERN_EMERALD' ? 'border-emerald-500 bg-emerald-500/5' : 'border-zinc-800 bg-zinc-950/40 hover:border-zinc-700'}`}
            >
              <div>
                <div className="flex justify-between items-center mb-2">
                  <span className="text-sm font-bold text-white">Modern Emerald</span>
                  {selectedTemplate === 'MODERN_EMERALD' && <div className="h-2 w-2 rounded-full bg-emerald-500" />}
                </div>
                <span className="text-[11px] text-zinc-400 leading-relaxed block">Solid emerald header block, custom badge styling, and vibrant green details.</span>
              </div>
              {/* Visual Preview Swatch */}
              <div className="w-full h-12 rounded-lg bg-emerald-950/40 border border-emerald-900/30 p-1.5 flex flex-col justify-between gap-1 mt-3">
                <div className="h-2 w-full bg-emerald-600 rounded-sm" />
                <div className="h-1 w-full bg-zinc-800 rounded-sm" />
                <div className="flex justify-between items-center mt-1">
                  <div className="h-1.5 w-1/3 bg-emerald-500/40 rounded-sm" />
                  <div className="h-2 w-8 bg-emerald-500 rounded-sm" />
                </div>
              </div>
            </button>

            {/* Elegant Blue Template Card */}
            <button
              type="button"
              onClick={() => setSelectedTemplate('ELEGANT_BLUE')}
              className={`group text-left p-4 rounded-xl border transition flex flex-col justify-between h-48 ${selectedTemplate === 'ELEGANT_BLUE' ? 'border-emerald-500 bg-emerald-500/5' : 'border-zinc-800 bg-zinc-950/40 hover:border-zinc-700'}`}
            >
              <div>
                <div className="flex justify-between items-center mb-2">
                  <span className="text-sm font-bold text-white">Elegant Navy</span>
                  {selectedTemplate === 'ELEGANT_BLUE' && <div className="h-2 w-2 rounded-full bg-emerald-500" />}
                </div>
                <span className="text-[11px] text-zinc-400 leading-relaxed block">Deep slate header, navy borders, and clear information boxes.</span>
              </div>
              {/* Visual Preview Swatch */}
              <div className="w-full h-12 rounded-lg bg-slate-950/60 border border-slate-800 p-1.5 flex flex-col justify-between gap-1 mt-3">
                <div className="h-2 w-full bg-slate-800 rounded-sm" />
                <div className="h-1 w-full bg-zinc-800 rounded-sm" />
                <div className="flex justify-between items-center mt-1">
                  <div className="h-1.5 w-1/3 bg-blue-500/40 rounded-sm" />
                  <div className="h-2 w-8 bg-blue-500 rounded-sm" />
                </div>
              </div>
            </button>

            {/* Custom Banner/Letterhead Template Card */}
            <button
              type="button"
              onClick={() => setSelectedTemplate('CUSTOM_HEADER')}
              className={`group text-left p-4 rounded-xl border transition flex flex-col justify-between h-48 ${selectedTemplate === 'CUSTOM_HEADER' ? 'border-emerald-500 bg-emerald-500/5' : 'border-zinc-800 bg-zinc-950/40 hover:border-zinc-700'}`}
            >
              <div>
                <div className="flex justify-between items-center mb-2">
                  <span className="text-sm font-bold text-white">Custom Header</span>
                  {selectedTemplate === 'CUSTOM_HEADER' && <div className="h-2 w-2 rounded-full bg-emerald-500" />}
                </div>
                <span className="text-[11px] text-zinc-400 leading-relaxed block">Fully customizable letterhead. Edit company details or logo inline on the bill page.</span>
              </div>
              {/* Visual Preview Swatch */}
              <div className="w-full h-12 rounded-lg bg-zinc-950/60 border border-dashed border-zinc-750 p-1.5 flex flex-col justify-between mt-3">
                <div className="h-2 w-3/4 border border-dashed border-zinc-700 rounded-sm bg-zinc-900" />
                <div className="h-1 w-full bg-zinc-800 rounded-sm" />
                <div className="flex justify-between items-center">
                  <div className="h-1 w-1/2 bg-zinc-800 rounded-sm" />
                  <div className="h-2 w-6 bg-zinc-700 rounded-sm" />
                </div>
              </div>
            </button>
          </div>

          <div className="flex justify-end gap-3 pt-2 border-t border-zinc-800">
            <button
              type="button"
              onClick={() => setShowTemplateModal(false)}
              className="rounded-lg bg-zinc-800 hover:bg-zinc-700 px-4 py-2.5 text-xs font-semibold text-white border border-zinc-700 transition"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSaveTemplate}
              disabled={savingTemplate}
              className="rounded-lg bg-emerald-500 hover:bg-emerald-400 px-5 py-2.5 text-xs font-semibold text-zinc-950 transition disabled:opacity-50"
            >
              {savingTemplate ? 'Saving...' : 'Apply Template'}
            </button>
          </div>
        </div>
      </div>
    );
  };

  if (loading) {
    return (
      <SidebarLayout>
        <div className="flex h-[60vh] items-center justify-center">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-t-emerald-500 border-zinc-800" />
        </div>
      </SidebarLayout>
    );
  }

  // Print view display
  if (createdInvoice) {
    const cust = createdInvoice.customer;
    return (
      <SidebarLayout>
        <FeatureGate featureKey="billingEnabled" featureName="Billing Engine">
          <div className="space-y-6 max-w-4xl mx-auto no-print">
          {/* Action buttons */}
          <div className="flex flex-wrap items-center justify-between gap-3 bg-zinc-900 border border-zinc-800 p-4 rounded-2xl shrink-0">
            <div className="flex items-center gap-3">
              <div className="h-10 w-10 bg-emerald-500/10 text-emerald-500 flex items-center justify-center rounded-xl">
                <CheckCircle className="h-5 w-5" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-bold text-white text-sm">
                    {createdInvoice.convertedFromAdvanceNumber
                      ? 'Final Tax Bill Generated!'
                      : createdInvoice.isAdvance
                      ? 'Advance Bill Created!'
                      : 'Invoice Created Successfully!'}
                  </h3>
                  {createdInvoice.isAdvance && (
                    <span className="rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-amber-500/20 text-amber-300 border border-amber-500/30">
                      Advance Bill
                    </span>
                  )}
                  {createdInvoice.convertedFromAdvanceNumber && (
                    <span className="rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-purple-500/20 text-purple-300 border border-purple-500/30">
                      Final Tax Bill (from #{createdInvoice.convertedFromAdvanceNumber})
                    </span>
                  )}
                  <span className={`inline-block rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                    createdInvoice.status === 'VOID'
                      ? 'bg-rose-500/20 text-rose-300 border-rose-500/30'
                      : createdInvoice.status === 'PAID'
                      ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30'
                      : createdInvoice.status === 'PARTIALLY_PAID'
                      ? 'bg-amber-500/20 text-amber-300 border-amber-500/30'
                      : 'bg-yellow-500/10 text-yellow-400 border-yellow-500/20'
                  }`}>
                    {createdInvoice.status === 'VOID' ? 'Cancelled' : createdInvoice.status === 'PARTIALLY_PAID' ? 'Advance Bill (Partially Paid)' : createdInvoice.status === 'PAID' ? 'Completed (Fully Paid)' : 'Payment Pending'}
                  </span>
                </div>
                {createdInvoice.status === 'VOID' && createdInvoice.cancelReason && (
                  <p className="mt-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200">
                    <span className="font-bold uppercase tracking-wider">Cancelled:</span>{' '}
                    {createdInvoice.cancelReason}
                    {createdInvoice.cancelledAt && (
                      <span className="text-rose-300/70">
                        {' '}— {new Date(createdInvoice.cancelledAt).toLocaleDateString('en-IN')}
                      </span>
                    )}
                  </p>
                )}
                <p className="text-zinc-450 text-[11px] text-zinc-500">
                  Invoice Ref: <span className="font-semibold text-zinc-300">{createdInvoice.invoiceNumber}</span>
                  {createdInvoice.convertedFromAdvanceNumber && (
                    <span className="ml-2 text-purple-400 font-medium">
                      (Auto-generated upon full settlement of Advance Bill #{createdInvoice.convertedFromAdvanceNumber})
                    </span>
                  )}
                </p>
                {createdInvoice.advanceConverted && createdInvoice.convertedInvoiceId && (
                  <div className="mt-1 flex items-center gap-2">
                    <span className="text-[11px] font-medium text-emerald-400">
                      ✓ Advance settled. Final Tax Bill generated:
                    </span>
                    <button
                      type="button"
                      onClick={async () => {
                        const finalInv = await api.get(`/invoices/${createdInvoice.convertedInvoiceId}`);
                        setCreatedInvoice(finalInv);
                      }}
                      className="text-[11px] font-bold text-emerald-300 underline hover:text-emerald-200"
                    >
                      View Final Bill →
                    </button>
                  </div>
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              {!isUser && !createdInvoice.advanceConverted && createdInvoice.status !== 'VOID' && (
                <button
                  type="button"
                  onClick={() => handleEditAdvanceBill(createdInvoice)}
                  className="flex items-center gap-1.5 rounded-lg bg-purple-500/20 hover:bg-purple-500/30 px-3.5 py-2 text-xs font-bold text-purple-200 border border-purple-500/40 shadow-sm transition"
                >
                  <Pencil className="h-4 w-4 text-purple-400" />
                  <span>✏️ Edit Bill Items & Rates</span>
                </button>
              )}
              {!isUser && (
              <button
                type="button"
                onClick={() => {
                  setSelectedTemplate((user as any)?.tenant?.invoiceTemplate || 'CLASSIC');
                  setShowTemplateModal(true);
                }}
                className="flex items-center gap-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 px-4 py-2 text-xs font-semibold text-white border border-zinc-700"
              >
                <Sparkles className="h-4 w-4 text-emerald-450" />
                <span>Change Template</span>
              </button>
              )}
              <button
                onClick={handlePrint}
                className="flex items-center gap-2 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400"
              >
                <Printer className="h-4 w-4" />
                <span>Print Invoice</span>
              </button>
              <button
                onClick={handleSavePdf}
                disabled={savingPdf}
                className="flex items-center gap-2 rounded-lg bg-blue-500 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-400 disabled:opacity-60"
              >
                <Download className="h-4 w-4" />
                <span>{savingPdf ? 'Saving...' : 'Save Bill'}</span>
              </button>
              <button
                onClick={handleSendWhatsApp}
                disabled={sendingWhatsApp}
                title="Customer ke WhatsApp par bill bhejein"
                className="flex items-center gap-2 rounded-lg bg-[#25D366] px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-[#1ebe5b] disabled:opacity-60"
              >
                <MessageCircle className="h-4 w-4" />
                <span>{sendingWhatsApp ? 'Opening...' : 'Send on WhatsApp'}</span>
              </button>
              <button
                onClick={resetBilling}
                className="flex items-center gap-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 px-4 py-2 text-xs font-semibold text-white border border-zinc-700"
              >
                <Plus className="h-4 w-4" />
                <span>Create New Bill</span>
              </button>
            </div>
          </div>
        </div>

        {/* Printable Area (Styled to fit standard A4 sheets) */}
        {(() => {
          const activeTemplate = (user as any)?.tenant?.invoiceTemplate || 'CLASSIC';
          const isEmerald = activeTemplate === 'MODERN_EMERALD';
          const isBlue = activeTemplate === 'ELEGANT_BLUE';
          
          return (
            <div className={`print-invoice-sheet bg-white text-zinc-900 p-4 sm:p-8 rounded-2xl border w-full max-w-4xl mx-auto mt-6 shadow-md overflow-hidden ${isEmerald ? 'border-emerald-300' : isBlue ? 'border-blue-300' : 'border-zinc-300'}`}>
              {/* e-Invoice Bar */}
              {(createdInvoice.irn || createdInvoice.ackNo) && (
                <div className="flex justify-between items-start border-b border-zinc-200 pb-4 mb-4 text-[10px] text-zinc-650">
                  <div className="space-y-1">
                    {createdInvoice.irn && (
                      <p><span className="font-bold text-zinc-800">IRN:</span> <span className="font-mono break-all text-zinc-900 font-semibold">{createdInvoice.irn}</span></p>
                    )}
                    <div className="flex gap-4">
                      {createdInvoice.ackNo && (
                        <p><span className="font-bold text-zinc-800">Ack No.:</span> <span className="text-zinc-900 font-semibold">{createdInvoice.ackNo}</span></p>
                      )}
                      {createdInvoice.ackDate && (
                        <p><span className="font-bold text-zinc-800">Ack Date:</span> <span className="text-zinc-900 font-semibold">{new Date(createdInvoice.ackDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}</span></p>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-col items-center shrink-0 border border-zinc-200 p-1.5 rounded-lg bg-zinc-50">
                    <span className="text-[8px] font-black uppercase text-zinc-500 tracking-wider mb-1">e-Invoice</span>
                    <QRCodeSVG
                      value={createdInvoice.irn || `ACK-${createdInvoice.ackNo}`}
                      size={50}
                      level="L"
                      marginSize={0}
                    />
                  </div>
                </div>
              )}

              {/* Header */}
              {activeTemplate === 'CUSTOM_HEADER' ? (
                <div className="-mx-8 -mt-8 mb-6 border-b border-zinc-200 p-6 bg-zinc-50/50 print:bg-transparent print:p-0 print:border-none">
                  {customHeaderUrlPreview || user?.tenant?.customHeaderUrl ? (
                    <div className="relative">
                      <img
                        src={customHeaderUrlPreview || user?.tenant?.customHeaderUrl}
                        alt="Custom Header"
                        className="w-full h-auto object-cover max-h-[140px]"
                      />
                      {/* Live input only visible in screen view */}
                      <div className="mt-2 flex gap-2 print:hidden items-center">
                        <input
                          type="file"
                          accept="image/*"
                          onChange={handleHeaderUpload}
                          className="hidden"
                          id="header-file-upload-preview"
                        />
                        <label
                          htmlFor="header-file-upload-preview"
                          className="flex items-center gap-1 px-3 py-1.5 border border-zinc-350 bg-white text-zinc-700 text-xs rounded font-semibold cursor-pointer hover:bg-zinc-50 shrink-0"
                        >
                          Upload New Banner
                        </label>
                        <input
                          type="text"
                          className="text-[10px] w-full px-2 py-1.5 border border-zinc-300 bg-white rounded"
                          placeholder="Or paste banner image URL..."
                          value={customHeaderUrlPreview}
                          onChange={(e) => setCustomHeaderUrlPreview(e.target.value)}
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <div className="print:hidden bg-emerald-50/70 border border-emerald-200 text-emerald-800 p-3 rounded-xl text-xs mb-4">
                        💡 <strong>Custom Header:</strong> Upload image files or type company details directly below (dashed borders hide when printing).
                      </div>
                      
                      <div className="print:hidden grid gap-3 grid-cols-2 mb-4">
                        <div>
                          <label className="text-[10px] font-bold text-zinc-550 block uppercase tracking-wider">Image Banner (Upload or URL)</label>
                          <div className="mt-1.5 flex gap-2">
                            <input
                              type="file"
                              accept="image/*"
                              onChange={handleHeaderUpload}
                              className="hidden"
                              id="header-file-upload"
                            />
                            <label
                              htmlFor="header-file-upload"
                              className="flex items-center justify-center gap-1 px-3 py-1.5 border border-zinc-200 bg-white text-zinc-700 text-xs rounded font-semibold cursor-pointer hover:bg-zinc-50 shrink-0"
                            >
                              Upload File
                            </label>
                            <input
                              type="text"
                              className="text-xs w-full px-2.5 py-1.5 border border-zinc-200 bg-zinc-50 text-zinc-900 rounded focus:border-emerald-500 focus:bg-white focus:outline-none"
                              placeholder="Or paste URL..."
                              value={customHeaderUrlPreview}
                              onChange={(e) => setCustomHeaderUrlPreview(e.target.value)}
                            />
                          </div>
                        </div>
                        <div>
                          <label className="text-[10px] font-bold text-zinc-550 block uppercase tracking-wider">Logo Image (Upload or URL)</label>
                          <div className="mt-1.5 flex gap-2">
                            <input
                              type="file"
                              accept="image/*"
                              onChange={handleLogoUpload}
                              className="hidden"
                              id="logo-file-upload"
                            />
                            <label
                              htmlFor="logo-file-upload"
                              className="flex items-center justify-center gap-1 px-3 py-1.5 border border-zinc-200 bg-white text-zinc-700 text-xs rounded font-semibold cursor-pointer hover:bg-zinc-50 shrink-0"
                            >
                              Upload File
                            </label>
                            <input
                              type="text"
                              className="text-xs w-full px-2.5 py-1.5 border border-zinc-200 bg-zinc-50 text-zinc-900 rounded focus:border-emerald-500 focus:bg-white focus:outline-none"
                              placeholder="Or paste URL..."
                              value={customLogoUrlPreview}
                              onChange={(e) => setCustomLogoUrlPreview(e.target.value)}
                            />
                          </div>
                        </div>
                      </div>

                      <div className="flex items-start gap-4">
                        {(customLogoUrlPreview || user?.tenant?.logoUrl) && (
                          <img
                            src={customLogoUrlPreview || user?.tenant?.logoUrl}
                            alt="Logo"
                            className="h-16 w-16 rounded-xl object-contain border border-zinc-250 bg-white p-1 shrink-0"
                          />
                        )}
                        <div className="flex-1 space-y-1.5 min-w-0">
                          {/* Screen Inputs */}
                          <div className="print:hidden space-y-2">
                            <input
                              type="text"
                              className="w-full text-xl font-black uppercase text-zinc-900 border-b border-dashed border-zinc-300 focus:border-emerald-500 focus:outline-none bg-transparent"
                              placeholder="Business/Company Name *"
                              value={customBusinessName}
                              onChange={(e) => setCustomBusinessName(e.target.value)}
                            />
                            <textarea
                              className="w-full text-xs text-zinc-600 border-b border-dashed border-zinc-300 focus:border-emerald-500 focus:outline-none bg-transparent resize-none"
                              rows={2}
                              placeholder="Business Address Details..."
                              value={customBusinessAddress}
                              onChange={(e) => setCustomBusinessAddress(e.target.value)}
                            />
                            <div className="grid gap-4 sm:grid-cols-2">
                              <input
                                type="text"
                                className="text-xs text-zinc-600 border-b border-dashed border-zinc-300 focus:border-emerald-500 focus:outline-none bg-transparent"
                                placeholder="Contact Number (Phone)"
                                value={customBusinessPhone}
                                onChange={(e) => setCustomBusinessPhone(e.target.value)}
                              />
                              <input
                                type="text"
                                className="text-xs font-bold text-zinc-800 border-b border-dashed border-zinc-300 focus:border-emerald-500 focus:outline-none bg-transparent uppercase"
                                placeholder="GSTIN (e.g. 06HSCPK1608B1Z9)"
                                value={customBusinessGstin}
                                onChange={(e) => setCustomBusinessGstin(e.target.value)}
                              />
                            </div>
                          </div>

                          {/* Print Mode Texts */}
                          <div className="hidden print:block">
                            <h2 className="text-2xl font-black tracking-tight text-zinc-950 uppercase">
                              {customBusinessName || user?.tenant?.name || 'Business Name'}
                            </h2>
                            {(customBusinessAddress || user?.tenant?.address) && (
                              <p className="text-xs text-zinc-550 mt-1 max-w-sm whitespace-pre-line leading-relaxed">
                                {customBusinessAddress || user?.tenant?.address}
                              </p>
                            )}
                            {(customBusinessPhone || user?.tenant?.phone) && (
                              <p className="text-xs text-zinc-500 mt-0.5">
                                Phone: {customBusinessPhone || user?.tenant?.phone}
                              </p>
                            )}
                            {(customBusinessGstin || user?.tenant?.gstin) && (
                              <p className="text-xs font-bold mt-1 text-zinc-650">
                                GSTIN: <span className="uppercase">{customBusinessGstin || user?.tenant?.gstin}</span>
                              </p>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              ) : user?.tenant?.customHeaderUrl ? (
                <div className="-mx-8 -mt-8 mb-6 border-b border-zinc-200 overflow-hidden rounded-t-2xl">
                  <img
                    src={user.tenant.customHeaderUrl}
                    alt="Custom Header"
                    className="w-full h-auto object-cover max-h-[140px]"
                  />
                </div>
              ) : (
                <div className={
                  isEmerald
                    ? "flex justify-between items-center bg-emerald-600 text-white p-6 -mx-8 -mt-8 rounded-t-2xl border-b border-emerald-700"
                    : isBlue
                    ? "flex justify-between items-center bg-slate-900 text-white p-6 -mx-8 -mt-8 rounded-t-2xl border-b border-slate-800"
                    : "flex justify-between items-start border-b border-zinc-200 pb-6"
                }>
                  <div className="flex items-start gap-4">
                    {user?.tenant?.logoUrl && (
                      <img
                        src={user.tenant.logoUrl}
                        alt="Business Logo"
                        className={`h-16 w-16 rounded-xl object-contain border p-1 shrink-0 ${isEmerald ? 'border-emerald-500/30 bg-white' : isBlue ? 'border-slate-700 bg-white' : 'border-zinc-200/80 bg-zinc-50'}`}
                      />
                    )}
                    <div>
                      <h2 className={`text-2xl font-black tracking-tight uppercase ${isEmerald || isBlue ? 'text-white' : 'text-zinc-950'}`}>{user?.tenant?.name}</h2>
                      {user?.tenant?.address && <p className={`text-xs mt-1 max-w-sm whitespace-pre-line ${isEmerald ? 'text-emerald-100' : isBlue ? 'text-slate-350' : 'text-zinc-550'}`}>{user.tenant.address}</p>}
                      {user?.tenant?.phone && <p className={`text-xs mt-0.5 ${isEmerald ? 'text-emerald-200' : isBlue ? 'text-slate-400' : 'text-zinc-500'}`}>Phone: {user.tenant.phone}</p>}
                      {user?.tenant?.gstin && (
                        <p className={`text-xs font-bold mt-1 ${isEmerald ? 'bg-emerald-750 text-white px-2 py-0.5 rounded inline-block text-[10px]' : isBlue ? 'bg-slate-800 text-emerald-450 px-2 py-0.5 rounded inline-block text-[10px]' : 'text-zinc-650 text-emerald-750'}`}>
                          GSTIN: <span className="uppercase">{user.tenant.gstin}</span>
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* Client & Invoice Info Grid */}
              <div className="my-6 grid grid-cols-1 sm:grid-cols-3 gap-6 text-xs border-b border-zinc-200 pb-6">
                {/* Bill To */}
                <div>
                  <h4 className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">{L.billTo}</h4>
                  <p className="font-bold text-zinc-900 text-sm mt-1">{cust.name}</p>
                  {isClinicBiz && patientSummary(cust) && (
                    <p className="text-xs text-zinc-500 mt-0.5">{patientSummary(cust)}</p>
                  )}
                  {cust.address && <p className="text-xs text-zinc-500 mt-0.5 whitespace-pre-line leading-relaxed">{cust.address}</p>}
                  {cust.phone && <p className="text-xs text-zinc-500 mt-0.5">Phone: {cust.phone}</p>}
                  {cust.gstin && (
                    <p className={`text-xs font-bold mt-1 text-emerald-700`}>
                      GSTIN/UIN: <span className="uppercase">{cust.gstin}</span>
                    </p>
                  )}
                </div>

                {/* Ship To (Consignee) — a clinic shows the consultation instead */}
                <div>
                  {isClinicBiz ? (
                    <>
                      {createdInvoice.doctorName && (
                        <>
                          <h4 className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">Consulting Doctor</h4>
                          <p className="font-bold text-zinc-900 text-sm mt-1">{createdInvoice.doctorName}</p>
                        </>
                      )}
                      {createdInvoice.diagnosis && (
                        <>
                          <h4 className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider mt-3">Diagnosis</h4>
                          <p className="text-xs text-zinc-600 mt-0.5 whitespace-pre-line leading-relaxed">{createdInvoice.diagnosis}</p>
                        </>
                      )}
                    </>
                  ) : createdInvoice.consigneeName ? (
                    <>
                      <h4 className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">Ship To (Consignee)</h4>
                      <p className="font-bold text-zinc-900 text-sm mt-1">{createdInvoice.consigneeName}</p>
                      {createdInvoice.consigneeAddress && <p className="text-xs text-zinc-500 mt-0.5 whitespace-pre-line leading-relaxed">{createdInvoice.consigneeAddress}</p>}
                      {createdInvoice.consigneeGstin && (
                        <p className="text-xs font-bold mt-1 text-zinc-700">
                          GSTIN/UIN: <span className="uppercase">{createdInvoice.consigneeGstin}</span>
                        </p>
                      )}
                      {createdInvoice.consigneeState && (
                        <p className="text-xs text-zinc-500 mt-0.5">State: {createdInvoice.consigneeState}</p>
                      )}
                    </>
                  ) : (
                    <>
                      <h4 className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">Ship To (Consignee)</h4>
                      <p className="text-[10px] text-zinc-400 italic mt-2">Same as Buyer (Bill To)</p>
                    </>
                  )}
                </div>

                {/* Tax Invoice Info */}
                <div className="text-right flex flex-col justify-start items-end">
                  <h3 className={`text-xl font-bold tracking-wider uppercase ${isEmerald ? 'text-emerald-700 font-extrabold' : isBlue ? 'text-slate-900 font-extrabold' : 'text-zinc-950 font-black'}`}>
                    TAX INVOICE
                  </h3>
                  <span className={`inline-block mt-1 rounded-md px-2 py-0.5 text-[9px] font-black uppercase tracking-wider ${
                    createdInvoice.status === 'PAID'
                      ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                      : createdInvoice.status === 'PARTIALLY_PAID'
                      ? 'bg-amber-100 text-amber-900 border border-amber-300'
                      : 'bg-zinc-100 text-zinc-700 border border-zinc-300'
                  }`}>
                    {createdInvoice.status === 'PARTIALLY_PAID' ? 'ADVANCE / PARTIALLY PAID' : createdInvoice.status === 'PAID' ? 'PAID IN FULL' : 'PAYMENT PENDING'}
                  </span>
                  <div className="mt-2 text-xs space-y-1 text-zinc-650">
                    <p>Invoice No: <span className="font-mono font-bold text-zinc-900">{createdInvoice.invoiceNumber}</span></p>
                    {createdInvoice.convertedFromAdvanceNumber && (
                      <p className="text-[11px] font-semibold text-emerald-700 no-print">
                        Advance Ref: <span className="font-mono">{createdInvoice.convertedFromAdvanceNumber}</span>
                      </p>
                    )}
                    <p>Date: <span className="font-medium text-zinc-900">{new Date(createdInvoice.date).toLocaleDateString('en-IN')}</span></p>
                    <p>Due Date: <span className="font-medium text-zinc-900">{new Date(createdInvoice.dueDate).toLocaleDateString('en-IN')}</span></p>
                  </div>
                </div>
              </div>

              {/* Transport & Order Details Box */}
              {(createdInvoice.deliveryNote || createdInvoice.buyersOrderNo || createdInvoice.despatchDocNo || createdInvoice.termsOfDelivery || createdInvoice.vehicleNumber) && (
                <div className="border border-zinc-200 rounded-xl grid grid-cols-2 sm:grid-cols-4 text-[10px] text-zinc-600 mb-6 overflow-hidden divide-x divide-y divide-zinc-200">
                  <div className="p-2 min-w-0">
                    <span className="font-bold text-zinc-400 block uppercase tracking-wider text-[8px]">Delivery Note</span>
                    <span className="text-zinc-800 font-medium truncate block">{createdInvoice.deliveryNote || '-'}</span>
                  </div>
                  <div className="p-2 min-w-0">
                    <span className="font-bold text-zinc-400 block uppercase tracking-wider text-[8px]">Mode/Terms of Payment</span>
                    <span className="text-zinc-800 font-medium truncate block">{createdInvoice.paymentTerms || '-'}</span>
                  </div>
                  <div className="p-2 min-w-0">
                    <span className="font-bold text-zinc-400 block uppercase tracking-wider text-[8px]">Buyer's Order No.</span>
                    <span className="text-zinc-800 font-medium truncate block">{createdInvoice.buyersOrderNo || '-'}</span>
                  </div>
                  <div className="p-2 min-w-0">
                    <span className="font-bold text-zinc-400 block uppercase tracking-wider text-[8px]">Despatch Doc No.</span>
                    <span className="text-zinc-800 font-medium truncate block">{createdInvoice.despatchDocNo || '-'}</span>
                  </div>
                  <div className="p-2 min-w-0 border-t border-zinc-200">
                    <span className="font-bold text-zinc-400 block uppercase tracking-wider text-[8px]">Despatched Through</span>
                    <span className="text-zinc-800 font-medium truncate block">{createdInvoice.despatchedThrough || '-'}</span>
                  </div>
                  <div className="p-2 min-w-0 border-t border-zinc-200">
                    <span className="font-bold text-zinc-400 block uppercase tracking-wider text-[8px]">Destination</span>
                    <span className="text-zinc-800 font-medium truncate block">{createdInvoice.destination || '-'}</span>
                  </div>
                  <div className="p-2 min-w-0 border-t border-zinc-200">
                    <span className="font-bold text-zinc-400 block uppercase tracking-wider text-[8px]">Vehicle No.</span>
                    <span className="text-zinc-800 font-medium truncate block">{createdInvoice.vehicleNumber || '-'}</span>
                  </div>
                  <div className="p-2 min-w-0 border-t border-zinc-200">
                    <span className="font-bold text-zinc-400 block uppercase tracking-wider text-[8px]">Terms of Delivery</span>
                    <span className="text-zinc-800 font-medium truncate block">{createdInvoice.termsOfDelivery || '-'}</span>
                  </div>
                </div>
              )}

              {/* Table — scrolls inside its own box on a phone, so the sheet never breaks */}
              <div className="invoice-table-scroll -mx-4 sm:mx-0 px-4 sm:px-0 overflow-x-auto">
              <table className="w-full min-w-[560px] sm:min-w-0 text-left text-xs border-collapse mt-4">
                <thead>
                  <tr className={`uppercase font-bold border-t border-b ${isEmerald ? 'bg-emerald-50 text-emerald-950 border-emerald-200' : isBlue ? 'bg-slate-100 text-slate-850 border-slate-300' : 'bg-zinc-100 text-zinc-700 border-zinc-200'}`}>
                    <th className="py-2.5 px-2 w-8">#</th>
                    <th className="py-2.5 px-2">{L.lineItem}</th>
                    <th className="py-2.5 px-2 text-center w-24">HSN/SAC</th>
                    <th className="py-2.5 px-2 text-right">Price</th>
                    <th className="py-2.5 px-2 text-center">Qty</th>
                    <th className="py-2.5 px-2 text-right">GST %</th>
                    <th className="py-2.5 px-2 text-right">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {createdInvoice.items.map((item: any, idx: number) => (
                    <tr key={item.id} className="border-b border-zinc-200/60">
                      <td className="py-3 px-2 text-zinc-400">{idx + 1}</td>
                      <td className="py-3 px-2 font-bold text-zinc-900">{item.name}</td>
                      <td className="py-3 px-2 text-center font-semibold font-mono text-zinc-600">{item.hsnCode || '-'}</td>
                      <td className="py-3 px-2 text-right">{formatCurrency(item.price)}</td>
                      <td className="py-3 px-2 text-center font-semibold">{item.qty} {isTravel ? 'Pack' : ''}</td>
                      <td className="py-3 px-2 text-right">{item.taxRate}%</td>
                      <td className="py-3 px-2 text-right font-bold text-zinc-900">{formatCurrency(item.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>

              {/* Payment Details & Summary Calculations */}
              <div className="flex flex-col sm:flex-row justify-between items-start gap-6 mt-6 border-t border-zinc-200 pt-6">
                {/* Left side: Payment Info & UPI QR Code */}
                <div className="flex-1 space-y-4 text-xs sm:min-w-[260px] w-full min-w-0">
                  {((user as any)?.tenant?.bankAccountName || (user as any)?.tenant?.bankAccountNumber || (user as any)?.tenant?.bankIfsc) && (
                    <div>
                      <h4 className={`text-[10px] font-bold uppercase tracking-wider mb-2 ${isEmerald ? 'text-emerald-800' : isBlue ? 'text-blue-800' : 'text-zinc-500'}`}>Payment Bank Details</h4>
                      <div className="space-y-1 text-zinc-700">
                        {(user as any)?.tenant?.bankAccountName && (
                          <p><span className="font-semibold text-zinc-500">A/C Name:</span> {(user as any)?.tenant?.bankAccountName}</p>
                        )}
                        {(user as any)?.tenant?.bankAccountNumber && (
                          <p><span className="font-semibold text-zinc-500">A/C Number:</span> {(user as any)?.tenant?.bankAccountNumber}</p>
                        )}
                        {(user as any)?.tenant?.bankIfsc && (
                          <p><span className="font-semibold text-zinc-500">IFSC Code:</span> <span className="uppercase">{(user as any)?.tenant?.bankIfsc}</span></p>
                        )}
                      </div>
                    </div>
                  )}

                  {/* QR Code Pay */}
                  {(user as any)?.tenant?.upiId && (
                    <div className="flex items-center gap-4 bg-zinc-50 border border-zinc-200/80 p-3 rounded-xl max-w-sm">
                      <div className="bg-white p-1 rounded-lg border border-zinc-150 shrink-0">
                        {/* Generate UPI Pay QR Code */}
                        {(() => {
                          const upiId = (user as any)?.tenant?.upiId || '';
                          const businessName = user?.tenant?.name || '';
                          // An advance bill's QR asks for the advance itself, not
                          // the full value of the bill; a regular bill asks for
                          // its total.
                          const payAmt = createdInvoice.isAdvance
                            ? createdInvoice.amountPaid || createdInvoice.totalAmount
                            : createdInvoice.totalAmount;
                          // UPI URL structure: upi://pay?pa=upiId&pn=name&am=amount&cu=INR
                          const upiUrl = `upi://pay?pa=${upiId}&pn=${encodeURIComponent(businessName)}&am=${payAmt}&cu=INR`;
                          return (
                            <QRCodeSVG
                              value={upiUrl}
                              size={80}
                              level="M"
                              marginSize={1}
                            />
                          );
                        })()}
                      </div>
                      <div>
                        <h5 className="font-bold text-zinc-800 text-[11px] uppercase tracking-wider">Scan & Pay</h5>
                        <p className="text-[10px] text-zinc-500 mt-0.5 leading-relaxed">Scan this QR code using any UPI app (GPay, PhonePe, Paytm, BHIM) to make an instant payment.</p>
                      </div>
                    </div>
                  )}
                </div>

                {/* Right side: Calculations */}
                <div className={`w-64 space-y-2 text-xs border-t sm:border-t-0 pt-4 sm:pt-0 shrink-0 ${isEmerald ? 'bg-emerald-50/30 p-4 rounded-xl border-emerald-100' : isBlue ? 'bg-slate-50 p-4 rounded-xl border-slate-200' : 'border-zinc-200'}`}>
                  {Number(createdInvoice.discountAmount || 0) > 0 ? (
                    <>
                      <div className="flex justify-between text-zinc-550">
                        <span>Subtotal:</span>
                        <span>{formatCurrency(createdInvoice.subTotal + createdInvoice.discountAmount)}</span>
                      </div>
                      <div className="flex justify-between text-red-600">
                        <span>Discount{createdInvoice.items?.[0]?.discountRate ? ` (${createdInvoice.items[0].discountRate}%)` : ''}:</span>
                        <span className="font-semibold">- {formatCurrency(createdInvoice.discountAmount)}</span>
                      </div>
                      <div className="flex justify-between text-zinc-550">
                        <span>Taxable Amount:</span>
                        <span>{formatCurrency(createdInvoice.subTotal)}</span>
                      </div>
                    </>
                  ) : (
                    <div className="flex justify-between text-zinc-550">
                      <span>Subtotal:</span>
                      <span>{formatCurrency(createdInvoice.subTotal)}</span>
                    </div>
                  )}

                  {(() => {
                    const myState = user?.tenant?.stateCode || user?.tenant?.gstin?.slice(0, 2) || '';
                    const custState = createdInvoice.customer?.stateCode || createdInvoice.customer?.gstin?.slice(0, 2) || createdInvoice.consigneeState || '';
                    const isInter = taxType === 'INTER' || (Boolean(myState && custState && myState !== custState));

                    if (isInter) {
                      return (
                        <div className="flex justify-between text-zinc-600">
                          <span>IGST:</span>
                          <span className="font-semibold">{formatCurrency(createdInvoice.taxAmount)}</span>
                        </div>
                      );
                    }
                    return (
                      <>
                        <div className="flex justify-between text-zinc-600">
                          <span>CGST:</span>
                          <span className="font-semibold">{formatCurrency(createdInvoice.taxAmount / 2)}</span>
                        </div>
                        <div className="flex justify-between text-zinc-600">
                          <span>SGST:</span>
                          <span className="font-semibold">{formatCurrency(createdInvoice.taxAmount / 2)}</span>
                        </div>
                      </>
                    );
                  })()}

                  <div className="flex justify-between text-zinc-550 border-b border-zinc-200 pb-2">
                    <span>Total Tax (GST):</span>
                    <span>{formatCurrency(createdInvoice.taxAmount)}</span>
                  </div>
                  {(() => {
                    const roundOff = createdInvoice.totalAmount - (createdInvoice.subTotal + createdInvoice.taxAmount);
                    if (Math.abs(roundOff) < 0.005) return null;
                    return (
                      <div className="flex justify-between text-zinc-550">
                        <span>Round Off:</span>
                        <span>{roundOff > 0 ? '+ ' : '- '}{formatCurrency(Math.abs(roundOff))}</span>
                      </div>
                    );
                  })()}
                  <div className="flex justify-between text-sm font-black text-zinc-950 pt-1">
                    <span>Grand Total:</span>
                    <span className={isEmerald ? 'text-emerald-700 text-sm font-black' : isBlue ? 'text-blue-700 text-sm font-black' : ''}>{formatCurrency(createdInvoice.totalAmount)}</span>
                  </div>

                  {Number(createdInvoice.amountPaid || 0) > 0 && (
                    <div className="flex justify-between text-xs font-bold text-emerald-700 pt-1.5 border-t border-zinc-200">
                      <span>Total Advance Received / Paid:</span>
                      <span>- {formatCurrency(createdInvoice.amountPaid)}</span>
                    </div>
                  )}

                  {/* Advance / Installments Schedule Breakdown */}
                  {createdInvoice.payments && createdInvoice.payments.length > 0 && (
                    <div className="mt-2 pt-2 border-t border-dashed border-zinc-300 space-y-1 bg-zinc-50/90 p-2.5 rounded-lg border border-zinc-200">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-zinc-600 mb-1">
                        Advance Installments Breakdown:
                      </div>
                      {createdInvoice.payments.map((p: any, pIdx: number) => {
                        const ordinal = pIdx === 0 ? '1st Advance' : pIdx === 1 ? '2nd Advance' : pIdx === 2 ? '3rd Advance' : `${pIdx + 1}th Advance`;
                        const dateFormatted = p.date ? new Date(p.date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '';
                        return (
                          <div key={p.id || pIdx} className="flex justify-between text-[11px] text-zinc-700">
                            <span className="font-medium">
                              {ordinal} ({dateFormatted})
                              {p.method ? ` • ${p.method}` : ''}
                              {p.referenceNo ? ` [${p.referenceNo}]` : ''}:
                            </span>
                            <span className="font-semibold text-emerald-700">{formatCurrency(p.amount)}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  <div className="flex justify-between text-sm font-black text-zinc-950 pt-1.5 border-t-2 border-zinc-300">
                    <span className={Number(createdInvoice.amountDue || 0) > 0 ? 'text-amber-800' : 'text-emerald-800'}>
                      {Number(createdInvoice.amountDue || 0) > 0 ? 'Balance Remaining Due:' : 'Net Balance Due:'}
                    </span>
                    <span className={Number(createdInvoice.amountDue || 0) > 0 ? 'text-amber-800' : 'text-emerald-800'}>
                      {formatCurrency(createdInvoice.amountDue ?? Math.max(0, createdInvoice.totalAmount - (createdInvoice.amountPaid || 0)))}
                    </span>
                  </div>
                </div>
              </div>

              {/* HSN/SAC Tax Summary Table */}
              {createdInvoice.items.some((item: any) => item.hsnCode) && (
                <div className="mt-8 border border-zinc-200 rounded-xl overflow-hidden text-[10px]">
                  <div className="bg-zinc-50 border-b border-zinc-200 px-3 py-2 font-bold text-zinc-700 uppercase tracking-wider">HSN/SAC Tax Summary</div>
                  {(() => {
                    const myState = user?.tenant?.stateCode || user?.tenant?.gstin?.slice(0, 2) || '';
                    const custState = createdInvoice.customer?.stateCode || createdInvoice.customer?.gstin?.slice(0, 2) || createdInvoice.consigneeState || '';
                    const isInter = taxType === 'INTER' || (Boolean(myState && custState && myState !== custState));

                    const groups: Record<string, { taxable: number; taxRate: number; taxAmt: number }> = {};
                    createdInvoice.items.forEach((item: any) => {
                      const hsn = item.hsnCode || 'N/A';
                      const qty = Number(item.qty) || 1;
                      const price = item.price || 0;
                      const discRate = item.discountRate || 0;
                      const taxable = (price * (1 - discRate / 100)) * qty;
                      const taxRate = item.taxRate || 0;
                      const taxAmt = taxable * (taxRate / 100);

                      if (!groups[hsn]) {
                        groups[hsn] = { taxable: 0, taxRate, taxAmt: 0 };
                      }
                      groups[hsn].taxable += taxable;
                      groups[hsn].taxAmt += taxAmt;
                    });

                    return (
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="bg-zinc-50/50 border-b border-zinc-200 text-zinc-500 font-bold">
                            <th className="p-2">HSN/SAC</th>
                            <th className="p-2 text-right">Taxable Value</th>
                            {isInter ? (
                              <>
                                <th className="p-2 text-center">IGST Rate</th>
                                <th className="p-2 text-right">IGST Amount</th>
                              </>
                            ) : (
                              <>
                                <th className="p-2 text-center">CGST Rate</th>
                                <th className="p-2 text-right">CGST Amount</th>
                                <th className="p-2 text-center">SGST Rate</th>
                                <th className="p-2 text-right">SGST Amount</th>
                              </>
                            )}
                            <th className="p-2 text-right">Total Tax</th>
                          </tr>
                        </thead>
                        <tbody>
                          {Object.entries(groups).map(([hsn, data]) => {
                            const halfRate = data.taxRate / 2;
                            const halfAmt = data.taxAmt / 2;
                            return (
                              <tr key={hsn} className="border-b border-zinc-200 last:border-0 text-zinc-700">
                                <td className="p-2 font-bold font-mono">{hsn}</td>
                                <td className="p-2 text-right">{formatCurrency(data.taxable)}</td>
                                {isInter ? (
                                  <>
                                    <td className="p-2 text-center">{data.taxRate}%</td>
                                    <td className="p-2 text-right">{formatCurrency(data.taxAmt)}</td>
                                  </>
                                ) : (
                                  <>
                                    <td className="p-2 text-center">{halfRate}%</td>
                                    <td className="p-2 text-right">{formatCurrency(halfAmt)}</td>
                                    <td className="p-2 text-center">{halfRate}%</td>
                                    <td className="p-2 text-right">{formatCurrency(halfAmt)}</td>
                                  </>
                                )}
                                <td className="p-2 text-right font-bold">{formatCurrency(data.taxAmt)}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    );
                  })()}
                </div>
              )}

              {/* Notes */}
              {createdInvoice.notes && (
                <div className="border-t border-zinc-150 mt-8 pt-4">
                  {parseNoteSections(createdInvoice.notes).filter((sec) => sec.body).map((sec, i) => (
                    <div key={i} className={i > 0 ? 'mt-3' : ''}>
                      <h5 className="inline-block rounded bg-zinc-100 px-2 py-0.5 text-[11px] font-extrabold text-zinc-900 uppercase tracking-wider">
                        {sec.heading || 'Notes & Terms'}
                      </h5>
                      <p className="text-xs text-zinc-600 mt-1.5 whitespace-pre-line leading-relaxed">{sec.body}</p>
                    </div>
                  ))}
                </div>
              )}

            </div>
          );
        })()}
        </FeatureGate>
        {renderTemplateModal()}
      </SidebarLayout>
    );
  }

  return (
    <SidebarLayout>
      <FeatureGate featureKey="billingEnabled" featureName="Billing Engine">
        <div className="space-y-6">

        {/* Free Trial Limit Reached Banner */}
        {user?.role !== 'SUPER_ADMIN' && planStatus?.isLimitReached && (
          <div className="rounded-2xl border-2 border-rose-500/30 bg-gradient-to-r from-rose-950/40 via-zinc-900/60 to-zinc-900/40 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-xl animate-in fade-in">
            <div className="flex items-start gap-3.5">
              <div className="h-10 w-10 rounded-xl bg-rose-500/20 text-rose-400 flex items-center justify-center shrink-0 border border-rose-500/30">
                <AlertTriangle className="h-5 w-5" />
              </div>
              <div>
                <h4 className="font-bold text-white text-base flex items-center gap-2">
                  Free Trial Limit Reached ({planStatus.invoicesCount}/{planStatus.maxFreeInvoices} Bills Used)
                </h4>
                <p className="text-xs text-zinc-300 mt-0.5">
                  You have created all 7 free bills. Please select our Basic Plan to generate this bill and unlock unlimited billing.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => openUpgradeModal('Free trial limit of 7 bills reached. Please select our Basic Plan to continue.')}
              className="flex items-center justify-center gap-2 py-2.5 px-5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-bold text-xs shadow-lg shadow-emerald-500/20 transition shrink-0"
            >
              <Zap className="h-4 w-4 fill-current" /> Select Plan
            </button>
          </div>
        )}

        {/* Editing Advance Bill Alert Banner */}
        {editingInvoiceId && (
          <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-200 animate-in fade-in">
            <div className="flex items-center gap-3">
              <span className="h-8 w-8 rounded-lg bg-amber-500/20 text-amber-400 flex items-center justify-center font-bold text-sm shrink-0">
                ✏️
              </span>
              <div>
                <p className="font-bold text-white text-sm">
                  Editing {editingIsAdvance ? 'Advance Bill' : 'Invoice'} #{editingInvoiceNumber}
                </p>
                <p className="text-zinc-300 text-xs mt-0.5">
                  {editingIsAdvance ? 'Advance Paid' : 'Amount Paid'}:{' '}
                  <strong className="text-emerald-400 font-bold">
                    {formatCurrency(editingAdvancePaid)}
                  </strong>{' '}
                  • Remaining Due:{' '}
                  <strong className="text-amber-400 font-bold">
                    {formatCurrency(Math.max(0, summary.totalAmount - editingAdvancePaid))}
                  </strong>
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={resetBilling}
              className="py-1.5 px-3 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 font-semibold text-xs border border-zinc-700 transition self-start sm:self-auto cursor-pointer"
            >
              Cancel Edit
            </button>
          </div>
        )}

        <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-4">
          <div>
            <h1 className="text-3xl font-extrabold text-white tracking-tight flex items-center gap-2">
              <Sparkles className="h-7 w-7 text-emerald-500" />
              <span>Billing Engine</span>
            </h1>
            <p className="mt-1 text-zinc-400 text-sm">Generate multi-tenant, GST-compliant tax invoices in real-time.</p>
          </div>
          {!isUser && (
          <button
            type="button"
            onClick={() => {
              setSelectedTemplate((user as any)?.tenant?.invoiceTemplate || 'CLASSIC');
              setShowTemplateModal(true);
            }}
            className="flex items-center gap-2 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-800 px-4 py-2.5 text-xs font-semibold text-zinc-800 dark:text-white transition self-start sm:self-center shadow-xs"
          >
            <Sparkles className="h-4 w-4 text-emerald-500 dark:text-emerald-400" />
            <span>Select Active Template</span>
          </button>
          )}
        </div>

        <div className="grid gap-6 lg:grid-cols-3">
          {/* Form (Left 2 columns) */}
          <div className="lg:col-span-2 space-y-6">
            <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/30 shadow-sm dark:shadow-none p-6 space-y-6">
              {/* Customer Selector & Date */}
              <div className="grid gap-6 sm:grid-cols-2">
                <div>
                  <div className="flex justify-between items-center">
                    <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 uppercase tracking-wider">{L.selectParty} *</label>
                    <button
                      type="button"
                      onClick={() => setShowCustomerModal(true)}
                      className="text-xs text-emerald-600 dark:text-emerald-400 hover:text-emerald-500 font-bold flex items-center gap-1 transition"
                    >
                      <Plus className="h-3 w-3" />
                      <span>{L.addParty}</span>
                    </button>
                  </div>
                  <select
                    value={selectedCustomerId}
                    onChange={(e) => setSelectedCustomerId(e.target.value)}
                    className="mt-2 block w-full rounded-lg border border-zinc-200 dark:border-zinc-805 bg-white dark:bg-zinc-950 px-3 py-2.5 text-sm text-zinc-900 dark:text-white focus:outline-none focus:border-emerald-500"
                  >
                    <option value="">-- Choose Customer --</option>
                    {customers.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} {c.phone ? `(${c.phone})` : ''}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 uppercase tracking-wider">Currency</label>
                  <div className="relative mt-2">
                    <select
                      value={currency}
                      onChange={(e) => {
                        setCurrency(e.target.value);
                        if (e.target.value === 'INR') setExchangeRate('');
                      }}
                      className="block w-full rounded-lg border border-zinc-200 dark:border-zinc-805 bg-white dark:bg-zinc-950 px-4 py-2.5 text-sm text-zinc-900 dark:text-white focus:outline-none focus:border-emerald-500"
                    >
                      {(currencies.length > 0
                        ? currencies
                        : [{ code: 'INR', name: 'Indian Rupee', symbol: '₹' }]
                      ).map((c: any) => (
                        <option key={c.code} value={c.code}>
                          {c.code} — {c.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  {currency !== 'INR' && (
                    <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-500">
                      Enter the item prices in {currency}. The books record the
                      rupee figure at the rate below.
                    </p>
                  )}
                </div>

                {currency !== 'INR' && (
                  <div>
                    <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 uppercase tracking-wider">
                      ₹ per 1 {currency} *
                    </label>
                    <div className="relative mt-2">
                      <input
                        type="number"
                        step="0.000001"
                        required
                        value={exchangeRate}
                        onChange={(e) => setExchangeRate(e.target.value)}
                        placeholder="83.00"
                        className="block w-full rounded-lg border border-zinc-200 dark:border-zinc-805 bg-white dark:bg-zinc-950 px-4 py-2.5 text-sm text-zinc-900 dark:text-white focus:outline-none focus:border-emerald-500"
                      />
                    </div>
                    <select
                      value={rateSource}
                      onChange={(e) => setRateSource(e.target.value)}
                      className="mt-2 block w-full rounded-lg border border-zinc-200 dark:border-zinc-805 bg-white dark:bg-zinc-950 px-4 py-2 text-xs text-zinc-900 dark:text-white focus:outline-none focus:border-emerald-500"
                    >
                      <option value="CBIC">CBIC notified rate (for GST)</option>
                      <option value="RBI">RBI reference rate</option>
                      <option value="BANK">Rate my bank gave me</option>
                      <option value="MANUAL">Entered by hand</option>
                    </select>
                    <p className="mt-1 text-[11px] text-zinc-500">
                      No rate is fetched for you: a rate nobody chose is a rate
                      nobody can defend to an auditor.
                    </p>
                  </div>
                )}

                {branches.length > 0 && (
                  <div>
                    <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 uppercase tracking-wider">Branch *</label>
                    <div className="relative mt-2">
                      <select
                        value={branchId}
                        onChange={(e) => setBranchId(e.target.value)}
                        className="block w-full rounded-lg border border-zinc-200 dark:border-zinc-805 bg-white dark:bg-zinc-950 px-4 py-2.5 text-sm text-zinc-900 dark:text-white focus:outline-none focus:border-emerald-500"
                      >
                        {branches.map((b: any) => (
                          <option key={b.id} value={b.id}>
                            {b.name} ({b.code})
                          </option>
                        ))}
                      </select>
                    </div>
                    <p className="mt-1 text-[11px] text-zinc-500">
                      Decides the bill number and the address printed on it.
                    </p>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 uppercase tracking-wider">Invoice Date *</label>
                  <div className="relative mt-2">
                    <Calendar className="absolute left-3 top-3 h-4.5 w-4.5 text-zinc-400 dark:text-zinc-500" />
                    <input
                      type="date"
                      required
                      value={date}
                      onChange={(e) => setDate(e.target.value)}
                      className="block w-full rounded-lg border border-zinc-200 dark:border-zinc-805 bg-white dark:bg-zinc-950 pl-10 pr-4 py-2.5 text-sm text-zinc-900 dark:text-white focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>
              </div>

              {/* Consultation details — clinics only */}
              {isClinicBiz && (
                <div className="grid gap-4 sm:grid-cols-2 rounded-xl border border-sky-200 dark:border-sky-500/30 bg-sky-50/60 dark:bg-sky-500/5 p-4">
                  <div>
                    <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 uppercase tracking-wider">Consulting Doctor</label>
                    <input
                      type="text"
                      value={extraFields.doctorName}
                      onChange={(e) => setExtraFields({ ...extraFields, doctorName: e.target.value })}
                      placeholder="e.g. Dr. A. Malawat"
                      className="mt-2 block w-full rounded-lg border border-zinc-200 dark:border-zinc-805 bg-white dark:bg-zinc-950 px-3 py-2.5 text-sm text-zinc-900 dark:text-white focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 uppercase tracking-wider">Diagnosis / Treatment</label>
                    <input
                      type="text"
                      value={extraFields.diagnosis}
                      onChange={(e) => setExtraFields({ ...extraFields, diagnosis: e.target.value })}
                      placeholder="Printed on the bill under the patient's details"
                      className="mt-2 block w-full rounded-lg border border-zinc-200 dark:border-zinc-805 bg-white dark:bg-zinc-950 px-3 py-2.5 text-sm text-zinc-900 dark:text-white focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>
              )}

              {/* GST Type Selector */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-slate-100 dark:bg-zinc-950/70 border border-slate-200 dark:border-zinc-800 rounded-xl p-3.5 text-xs">
                <div>
                  <span className="font-bold text-zinc-900 dark:text-white block">GST Tax Mode:</span>
                  <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                    {taxType === 'INTRA' ? 'Intra-State: CGST (50%) + SGST (50%)' : 'Inter-State: IGST (100%)'}
                  </span>
                </div>
                <div className="flex rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-1 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setTaxType('INTRA')}
                    className={`px-3 py-1.5 rounded-md font-bold transition ${
                      taxType === 'INTRA' ? 'bg-emerald-500 text-zinc-950 shadow' : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
                    }`}
                  >
                    Intra-State (CGST + SGST)
                  </button>
                  <button
                    type="button"
                    onClick={() => setTaxType('INTER')}
                    className={`px-3 py-1.5 rounded-md font-bold transition ${
                      taxType === 'INTER' ? 'bg-emerald-500 text-zinc-950 shadow' : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
                    }`}
                  >
                    Inter-State (IGST)
                  </button>
                </div>
              </div>

              {/* Items List */}
              <div className="space-y-4">
                <h3 className="text-sm font-bold text-zinc-900 dark:text-white uppercase tracking-wider border-b border-zinc-200 dark:border-zinc-800 pb-2">Line Items</h3>
                
                {items.map((item, idx) => (
                  <div key={idx} className="border-b border-zinc-850 pb-4 last:border-0 last:pb-0 space-y-3">
                    <div className="grid gap-3 sm:grid-cols-12 items-end">
                      {/* Select Product */}
                      <div className="sm:col-span-3">
                        <div className="flex justify-between items-center">
                          <label className="block text-[10px] font-semibold text-zinc-400 uppercase tracking-wider">{L.lineItem}</label>
                          <button
                            type="button"
                            onClick={() => {
                              setActiveProductItemIndex(idx);
                              setShowProductModal(true);
                            }}
                            className="text-[10px] text-emerald-450 hover:text-emerald-400 font-bold flex items-center transition"
                          >
                            <Plus className="h-2.5 w-2.5" />
                            <span>Quick Add</span>
                          </button>
                        </div>
                        <select
                          value={item.productId || ''}
                          onChange={(e) => handleProductSelect(idx, e.target.value)}
                          className="mt-1.5 block w-full rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 px-3 py-2 text-xs text-zinc-900 dark:text-white focus:outline-none focus:border-emerald-500"
                        >
                          <option value="">-- Choose Catalog Item --</option>
                          {products.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name} ({p.unit}) - {formatCurrency(p.salesPrice)}
                            </option>
                          ))}
                        </select>
                      </div>

                      {/* Manual name override */}
                      <div className="sm:col-span-2">
                        <label className="block text-[10px] font-semibold text-zinc-600 dark:text-zinc-400 uppercase tracking-wider">Item Label</label>
                        <input
                          type="text"
                          value={item.name}
                          onChange={(e) => handleItemChange(idx, 'name', e.target.value)}
                          className="mt-1.5 block w-full rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 px-3 py-2 text-xs text-zinc-900 dark:text-white focus:outline-none focus:border-emerald-500"
                          placeholder="Label"
                        />
                      </div>

                      {/* HSN/SAC */}
                      <div className="sm:col-span-2">
                        <label className="block text-[10px] font-semibold text-zinc-600 dark:text-zinc-400 uppercase tracking-wider">HSN/SAC</label>
                        <input
                          type="text"
                          value={item.hsnCode || ''}
                          onChange={(e) => handleItemChange(idx, 'hsnCode', e.target.value)}
                          className="mt-1.5 block w-full rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 px-2 py-2 text-xs text-zinc-900 dark:text-white focus:outline-none focus:border-emerald-500 text-center"
                          placeholder="HSN"
                        />
                      </div>

                      {/* Price (Calculated read-only or manual input) */}
                      <div className="sm:col-span-2">
                        <div className="flex justify-between items-center">
                          <label className="block text-[10px] font-semibold text-zinc-600 dark:text-zinc-400 uppercase tracking-wider">
                            {item.useSizeCalc ? 'Price (Calc)' : 'Price'}
                          </label>
                          <button
                            type="button"
                            onClick={() => handleItemChange(idx, 'useSizeCalc', !item.useSizeCalc)}
                            className={`text-[9px] font-bold px-1.5 py-0.5 rounded transition border ${
                              item.useSizeCalc
                                ? 'text-emerald-700 border-emerald-300 bg-emerald-50 dark:text-emerald-400 dark:border-emerald-500/30 dark:bg-emerald-500/10'
                                : 'text-zinc-600 border-zinc-200 dark:text-zinc-400 dark:border-zinc-800 hover:text-zinc-900 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                            }`}
                            title="Toggle Size & Dimensions Calculator"
                          >
                            📐 Size Calc
                          </button>
                        </div>
                        <input
                          type="text"
                          value={item.price}
                          readOnly={item.useSizeCalc}
                          onChange={(e) => {
                            if (item.useSizeCalc) return;
                            const val = e.target.value.replace(/[^0-9.]/g, '');
                            const parts = val.split('.');
                            if (parts.length > 2) return;
                            handleItemChange(idx, 'price', val);
                          }}
                          className={`mt-1.5 block w-full rounded-lg border px-3 py-2 text-xs focus:outline-none ${
                            item.useSizeCalc
                              ? 'bg-slate-100 border-zinc-200 text-zinc-500 dark:bg-zinc-900 dark:border-zinc-800 dark:text-zinc-400 cursor-not-allowed font-mono'
                              : 'bg-white border-zinc-200 dark:bg-zinc-950 dark:border-zinc-800 text-zinc-900 dark:text-white focus:border-emerald-500'
                          }`}
                        />
                      </div>

                      {/* Qty / Pack */}
                      <div className="sm:col-span-1">
                        <label className="block text-[10px] font-semibold text-zinc-600 dark:text-zinc-400 uppercase tracking-wider">
                          {isTravel ? 'Pack' : 'Qty'}
                        </label>
                        <input
                          type="text"
                          value={item.qty}
                          onChange={(e) => {
                            const val = e.target.value.replace(/[^0-9.]/g, '');
                            handleItemChange(idx, 'qty', val);
                          }}
                          className="mt-1.5 block w-full rounded-lg border border-zinc-200 dark:border-zinc-850 bg-white dark:bg-zinc-950 px-3 py-2 text-xs text-zinc-900 dark:text-white focus:outline-none focus:border-emerald-500 text-center"
                        />
                      </div>

                      {/* Tax % */}
                      <div className="sm:col-span-1">
                        <label className="block text-[10px] font-semibold text-zinc-600 dark:text-zinc-400 uppercase tracking-wider">Tax%</label>
                        <input
                          type="text"
                          value={item.taxRate}
                          onChange={(e) => {
                            const val = e.target.value.replace(/[^0-9.]/g, '');
                            const parts = val.split('.');
                            if (parts.length > 2) return;
                            handleItemChange(idx, 'taxRate', val);
                          }}
                          className="mt-1.5 block w-full rounded-lg border border-zinc-200 dark:border-zinc-850 bg-white dark:bg-zinc-950 px-3 py-2 text-xs text-zinc-900 dark:text-white focus:outline-none focus:border-emerald-500 text-center"
                        />
                      </div>

                      {/* Delete Action */}
                      <div className="sm:col-span-1 flex justify-center">
                        <button
                          onClick={() => removeItem(idx)}
                          disabled={items.length === 1}
                          className="p-2 rounded bg-red-500/10 border border-red-500/20 text-red-400 hover:bg-red-500 hover:text-zinc-950 transition disabled:opacity-50"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Size & Dimensions Calculator Panel */}
                    {item.useSizeCalc && (
                      <div className="mt-2.5 grid gap-3 sm:grid-cols-12 items-end bg-zinc-950/40 border border-zinc-850 rounded-xl p-3.5 shadow-inner">
                        <div className="sm:col-span-12 -mb-1 flex items-center justify-between border-b border-zinc-850 pb-2">
                          <span className="text-[10px] font-bold text-emerald-400 uppercase tracking-wider flex items-center gap-1">
                            📐 Size & Area Calculator
                          </span>
                          <span className="text-[9px] text-zinc-500 uppercase tracking-wider font-semibold">
                            Pricing Unit: <span className="font-bold text-zinc-400 font-mono">{item.pricingUnit}</span>
                          </span>
                        </div>

                        <div className="sm:col-span-2">
                          <label className="block text-[9px] font-bold text-zinc-400 uppercase tracking-wider">Width</label>
                          <div className="relative mt-1">
                            <input
                              type="text"
                              value={item.width || ''}
                              onChange={(e) => {
                                const val = e.target.value.replace(/[^0-9.]/g, '');
                                const parts = val.split('.');
                                if (parts.length > 2) return;
                                handleItemChange(idx, 'width', val);
                              }}
                              className="block w-full rounded-lg border border-zinc-800 bg-zinc-900 pr-7 pl-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-emerald-500 font-semibold"
                              placeholder="Width"
                            />
                            <span className="absolute right-2 top-2 text-[9px] text-zinc-500 font-bold uppercase">{item.sizeUnit?.toLowerCase()}</span>
                          </div>
                        </div>

                        {/* Height input (hidden if Running Feet/Meters) */}
                        {item.pricingUnit !== 'RFT' && item.pricingUnit !== 'RMTR' && (
                          <div className="sm:col-span-2">
                            <label className="block text-[9px] font-bold text-zinc-400 uppercase tracking-wider">Height</label>
                            <div className="relative mt-1">
                              <input
                                type="text"
                                value={item.height || ''}
                                onChange={(e) => {
                                  const val = e.target.value.replace(/[^0-9.]/g, '');
                                  const parts = val.split('.');
                                  if (parts.length > 2) return;
                                  handleItemChange(idx, 'height', val);
                                }}
                                className="block w-full rounded-lg border border-zinc-800 bg-zinc-900 pr-7 pl-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-emerald-500 font-semibold"
                                placeholder="Height"
                              />
                              <span className="absolute right-2 top-2 text-[9px] text-zinc-500 font-bold uppercase">{item.sizeUnit?.toLowerCase()}</span>
                            </div>
                          </div>
                        )}

                        <div className="sm:col-span-2">
                          <label className="block text-[9px] font-bold text-zinc-400 uppercase tracking-wider">Size Unit</label>
                          <select
                            value={item.sizeUnit || 'FT'}
                            onChange={(e) => handleItemChange(idx, 'sizeUnit', e.target.value)}
                            className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-white focus:outline-none focus:border-emerald-500 font-semibold"
                          >
                            <option value="FT">Feet (ft)</option>
                            <option value="IN">Inches (in)</option>
                            <option value="MTR">Meters (m)</option>
                          </select>
                        </div>

                        <div className="sm:col-span-2">
                          <label className="block text-[9px] font-bold text-zinc-400 uppercase tracking-wider">Pricing Unit</label>
                          <select
                            value={item.pricingUnit || 'SQFT'}
                            onChange={(e) => handleItemChange(idx, 'pricingUnit', e.target.value)}
                            className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-white focus:outline-none focus:border-emerald-500 font-semibold"
                          >
                            <option value="SQFT">Sq. Feet (SqFt)</option>
                            <option value="SQIN">Sq. Inches (SqIn)</option>
                            <option value="SQMTR">Sq. Meters (SqM)</option>
                            <option value="RFT">Running Feet (Rft)</option>
                            <option value="RMTR">Running Meter (Rmtr)</option>
                          </select>
                        </div>

                        <div className="sm:col-span-2">
                          <label className="block text-[9px] font-bold text-zinc-400 uppercase tracking-wider">Rate per Unit (₹)</label>
                          <input
                            type="text"
                            value={item.rate || ''}
                            onChange={(e) => {
                              const val = e.target.value.replace(/[^0-9.]/g, '');
                              const parts = val.split('.');
                              if (parts.length > 2) return;
                              handleItemChange(idx, 'rate', val);
                            }}
                            className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-emerald-500 font-semibold font-mono text-center"
                            placeholder="Rate"
                          />
                        </div>

                        <div className="sm:col-span-2 flex flex-col justify-end bg-zinc-900/50 border border-zinc-800/80 rounded-lg px-2.5 py-1 text-right select-none min-h-[34px]">
                          <span className="text-[8px] text-zinc-550 uppercase font-bold tracking-wider">Total Area</span>
                          <span className="text-[11px] font-mono font-bold text-emerald-450 text-emerald-400">
                            {item.area ? item.area.toFixed(2) : '0.00'} <span className="text-[9px] font-normal text-zinc-400">{item.pricingUnit}</span>
                          </span>
                        </div>
                      </div>
                    )}

                    {/* ── Batch / serial / expiry ───────────────────────────
                        Shown only when the chosen product is actually
                        tracked. The API refuses a batch-tracked line with no
                        batch, because the lot cannot be recovered afterwards
                        -- so this panel is what makes that refusal fair. */}
                    {(() => {
                      const prod = products.find((p) => p.id === item.productId);
                      const mode = (prod?.trackingMode || 'NONE').toUpperCase();
                      const wantsExpiry = Boolean(prod?.tracksExpiry);
                      if (mode === 'NONE' && !wantsExpiry) return null;

                      return (
                        <div className="mt-2.5 grid gap-3 sm:grid-cols-12 items-end bg-zinc-950/40 border border-zinc-850 rounded-xl p-3.5 shadow-inner">
                          <div className="sm:col-span-12 -mb-1 flex items-center justify-between border-b border-zinc-850 pb-2">
                            <span className="text-[10px] font-bold text-amber-400 uppercase tracking-wider">
                              Batch &amp; expiry — required for this product
                            </span>
                            <span className="text-[9px] text-zinc-500 uppercase tracking-wider font-semibold">
                              {mode === 'SERIAL' ? 'Serial tracked' : mode === 'BATCH' ? 'Batch tracked' : 'Expiry tracked'}
                            </span>
                          </div>

                          {mode === 'BATCH' && (
                            <div className="sm:col-span-4">
                              <label className="block text-[9px] font-bold text-zinc-400 uppercase tracking-wider">
                                Batch number
                              </label>
                              <input
                                type="text"
                                value={item.batchNumber || ''}
                                onChange={(e) =>
                                  handleItemChange(idx, 'batchNumber', e.target.value)
                                }
                                className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-emerald-500 font-mono"
                                placeholder="As printed on the pack"
                              />
                            </div>
                          )}

                          {mode === 'SERIAL' && (
                            <div className="sm:col-span-4">
                              <label className="block text-[9px] font-bold text-zinc-400 uppercase tracking-wider">
                                Serial number
                              </label>
                              <input
                                type="text"
                                value={item.serialNumber || ''}
                                onChange={(e) =>
                                  handleItemChange(idx, 'serialNumber', e.target.value)
                                }
                                className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-emerald-500 font-mono"
                                placeholder="One unit per line"
                              />
                            </div>
                          )}

                          {wantsExpiry && (
                            <div className="sm:col-span-4">
                              <label className="block text-[9px] font-bold text-zinc-400 uppercase tracking-wider">
                                Expires on
                              </label>
                              <input
                                type="date"
                                value={item.expiryDate || ''}
                                onChange={(e) =>
                                  handleItemChange(idx, 'expiryDate', e.target.value)
                                }
                                className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-emerald-500"
                              />
                            </div>
                          )}

                          <div className="sm:col-span-4 text-[9px] text-zinc-500 leading-snug">
                            {mode === 'SERIAL'
                              ? 'A serial number identifies one unit, so this line must be for a quantity of 1.'
                              : 'Recorded against the stock movement, so this sale can be traced to its lot later.'}
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                ))}

                <button
                  onClick={addNewItem}
                  className="flex items-center gap-1 text-xs font-semibold text-emerald-400 hover:text-emerald-300 transition mt-2"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add Line Item</span>
                </button>
              </div>

              {/* Additional Invoice Details — a travel agency and a clinic
                  have no consignee, dispatch or e-invoice leg to fill in. */}
              {user?.tenant?.businessType !== 'SERVICES_TRAVEL' && !isClinicBiz && (
                <div className="border border-zinc-800 bg-zinc-950/40 rounded-xl overflow-hidden mt-6">
                  <div className="px-5 py-3.5 border-b border-zinc-800 bg-zinc-900/40 flex items-center gap-2">
                    <FileText className="h-4 w-4 text-emerald-500" />
                    <h3 className="text-xs font-bold text-zinc-300 uppercase tracking-wider">Additional GST, Shipping & e-Invoice Details (Optional)</h3>
                  </div>

                  <div className="p-5 space-y-6 bg-zinc-950/20">
                    {/* Consignee */}
                    <div>
                      <h4 className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider mb-3">Consignee Details (Ship To)</h4>
                      <div className="grid gap-4 sm:grid-cols-2">
                        <div>
                          <label className="block text-[10px] text-zinc-400 font-semibold uppercase">Consignee Name</label>
                          <input
                            type="text"
                            name="consigneeName"
                            value={extraFields.consigneeName}
                            onChange={handleExtraFieldsChange}
                            className="mt-1.5 block w-full rounded-lg border border-zinc-805 bg-zinc-950 px-3 py-2 text-xs text-white placeholder-zinc-700 focus:outline-none focus:border-emerald-500"
                            placeholder="e.g. AALA PRINT HUB"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-zinc-400 font-semibold uppercase">Consignee GSTIN</label>
                          <input
                            type="text"
                            name="consigneeGstin"
                            value={extraFields.consigneeGstin}
                            onChange={handleExtraFieldsChange}
                            maxLength={15}
                            className="mt-1.5 block w-full rounded-lg border border-zinc-805 bg-zinc-950 px-3 py-2 text-xs text-white placeholder-zinc-700 focus:outline-none focus:border-emerald-500 uppercase"
                            placeholder="e.g. 06HSCPK1608B1Z9"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-zinc-400 font-semibold uppercase">Consignee State / Code</label>
                          <input
                            type="text"
                            name="consigneeState"
                            value={extraFields.consigneeState}
                            onChange={handleExtraFieldsChange}
                            className="mt-1.5 block w-full rounded-lg border border-zinc-805 bg-zinc-950 px-3 py-2 text-xs text-white placeholder-zinc-700 focus:outline-none focus:border-emerald-500"
                            placeholder="e.g. Haryana (Code: 06)"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-zinc-400 font-semibold uppercase">Consignee Address</label>
                          <input
                            type="text"
                            name="consigneeAddress"
                            value={extraFields.consigneeAddress}
                            onChange={handleExtraFieldsChange}
                            className="mt-1.5 block w-full rounded-lg border border-zinc-805 bg-zinc-950 px-3 py-2 text-xs text-white placeholder-zinc-700 focus:outline-none focus:border-emerald-500"
                            placeholder="Shipping Address"
                          />
                        </div>
                      </div>
                    </div>

                    {/* Dispatch & Delivery Info */}
                    <div className="border-t border-zinc-850 pt-4">
                      <h4 className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider mb-3">Dispatch & Delivery details</h4>
                      <div className="grid gap-4 sm:grid-cols-3">
                        <div>
                          <label className="block text-[10px] text-zinc-400 font-semibold uppercase">Delivery Note</label>
                          <input
                            type="text"
                            name="deliveryNote"
                            value={extraFields.deliveryNote}
                            onChange={handleExtraFieldsChange}
                            className="mt-1.5 block w-full rounded-lg border border-zinc-850 bg-zinc-950 px-3 py-2 text-xs text-white placeholder-zinc-700 focus:outline-none focus:border-emerald-500"
                            placeholder="Delivery Note/Terms"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-zinc-400 font-semibold uppercase">Mode/Terms of Payment</label>
                          <input
                            type="text"
                            name="paymentTerms"
                            value={extraFields.paymentTerms}
                            onChange={handleExtraFieldsChange}
                            className="mt-1.5 block w-full rounded-lg border border-zinc-850 bg-zinc-950 px-3 py-2 text-xs text-white placeholder-zinc-700 focus:outline-none focus:border-emerald-500"
                            placeholder="e.g. Cash / Bank Transfer"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-zinc-400 font-semibold uppercase">Buyer Order No.</label>
                          <input
                            type="text"
                            name="buyersOrderNo"
                            value={extraFields.buyersOrderNo}
                            onChange={handleExtraFieldsChange}
                            className="mt-1.5 block w-full rounded-lg border border-zinc-850 bg-zinc-950 px-3 py-2 text-xs text-white placeholder-zinc-700 focus:outline-none focus:border-emerald-500"
                            placeholder="Order Reference"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-zinc-400 font-semibold uppercase">Despatch Doc No.</label>
                          <input
                            type="text"
                            name="despatchDocNo"
                            value={extraFields.despatchDocNo}
                            onChange={handleExtraFieldsChange}
                            className="mt-1.5 block w-full rounded-lg border border-zinc-850 bg-zinc-950 px-3 py-2 text-xs text-white placeholder-zinc-700 focus:outline-none focus:border-emerald-500"
                            placeholder="LR / Doc No."
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-zinc-400 font-semibold uppercase">Despatched through</label>
                          <input
                            type="text"
                            name="despatchedThrough"
                            value={extraFields.despatchedThrough}
                            onChange={handleExtraFieldsChange}
                            className="mt-1.5 block w-full rounded-lg border border-zinc-850 bg-zinc-950 px-3 py-2 text-xs text-white placeholder-zinc-700 focus:outline-none focus:border-emerald-500"
                            placeholder="e.g. VRL Logistics"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-zinc-400 font-semibold uppercase">Destination</label>
                          <input
                            type="text"
                            name="destination"
                            value={extraFields.destination}
                            onChange={handleExtraFieldsChange}
                            className="mt-1.5 block w-full rounded-lg border border-zinc-850 bg-zinc-950 px-3 py-2 text-xs text-white placeholder-zinc-700 focus:outline-none focus:border-emerald-500"
                            placeholder="e.g. Faridabad"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-zinc-400 font-semibold uppercase">Vehicle No.</label>
                          <input
                            type="text"
                            name="vehicleNumber"
                            value={extraFields.vehicleNumber}
                            onChange={handleExtraFieldsChange}
                            className="mt-1.5 block w-full rounded-lg border border-zinc-850 bg-zinc-950 px-3 py-2 text-xs text-white placeholder-zinc-700 focus:outline-none focus:border-emerald-500"
                            placeholder="e.g. DL-1CA-1234"
                          />
                        </div>
                        <div className="sm:col-span-2">
                          <label className="block text-[10px] text-zinc-400 font-semibold uppercase">Terms of Delivery</label>
                          <input
                            type="text"
                            name="termsOfDelivery"
                            value={extraFields.termsOfDelivery}
                            onChange={handleExtraFieldsChange}
                            className="mt-1.5 block w-full rounded-lg border border-zinc-850 bg-zinc-950 px-3 py-2 text-xs text-white placeholder-zinc-700 focus:outline-none focus:border-emerald-500"
                            placeholder="e.g. Goods once sold will not be taken back."
                          />
                        </div>
                      </div>
                    </div>

                    {/* e-Invoice details */}
                    <div className="border-t border-zinc-850 pt-4">
                      <h4 className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider mb-3">e-Invoice Metadata</h4>
                      <div className="grid gap-4 sm:grid-cols-2">
                        <div>
                          <label className="block text-[10px] text-zinc-400 font-semibold uppercase">IRN (Invoice Reference Number)</label>
                          <input
                            type="text"
                            name="irn"
                            value={extraFields.irn}
                            onChange={handleExtraFieldsChange}
                            className="mt-1.5 block w-full rounded-lg border border-zinc-850 bg-zinc-950 px-3 py-2 text-xs text-white placeholder-zinc-700 focus:outline-none focus:border-emerald-500"
                            placeholder="64-char hex IRN string"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-zinc-400 font-semibold uppercase">Ack No.</label>
                          <input
                            type="text"
                            name="ackNo"
                            value={extraFields.ackNo}
                            onChange={handleExtraFieldsChange}
                            className="mt-1.5 block w-full rounded-lg border border-zinc-850 bg-zinc-950 px-3 py-2 text-xs text-white placeholder-zinc-700 focus:outline-none focus:border-emerald-500"
                            placeholder="Acknowledgement No."
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-zinc-400 font-semibold uppercase">Ack Date</label>
                          <input
                            type="date"
                            name="ackDate"
                            value={extraFields.ackDate}
                            onChange={handleExtraFieldsChange}
                            className="mt-1.5 block w-full rounded-lg border border-zinc-850 bg-zinc-950 px-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-500"
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}

            </div>
          </div>

          {/* Right sidebar calculation display (1 column) */}
          <div className="lg:col-span-1">
            <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/30 shadow-sm dark:shadow-none p-6 sticky top-24 space-y-6">
              <h3 className="text-sm font-bold text-zinc-900 dark:text-white uppercase tracking-wider">Billing Aggregation</h3>
              
              <div className="space-y-3 text-xs text-zinc-600 dark:text-zinc-400">
                <div className="flex justify-between">
                  <span>Item Subtotal:</span>
                  <span className="font-bold text-zinc-900 dark:text-white">{formatCurrency(summary.grossTotal)}</span>
                </div>

                <div className="flex justify-between items-center">
                  <span>Discount (%):</span>
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="0.01"
                    value={discountPercent}
                    onChange={(e) => setDiscountPercent(e.target.value)}
                    placeholder="0"
                    className="w-20 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2 py-1 text-right text-xs font-bold text-zinc-900 dark:text-white outline-none focus:border-emerald-500"
                  />
                </div>

                {summary.discountAmount > 0 && (
                  <>
                    <div className="flex justify-between text-red-500">
                      <span>Discount ({summary.discountRate}%):</span>
                      <span className="font-bold">- {formatCurrency(summary.discountAmount)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span>Taxable Amount:</span>
                      <span className="font-bold text-zinc-900 dark:text-white">{formatCurrency(summary.subTotal)}</span>
                    </div>
                  </>
                )}

                {taxType === 'INTER' ? (
                  <div className="flex justify-between text-blue-600 dark:text-blue-400">
                    <span>IGST (Integrated Tax):</span>
                    <span className="font-bold">{formatCurrency(summary.taxAmount)}</span>
                  </div>
                ) : (
                  <>
                    <div className="flex justify-between text-zinc-600 dark:text-zinc-400">
                      <span>CGST (Central Tax 50%):</span>
                      <span className="font-bold text-zinc-900 dark:text-white">{formatCurrency(summary.taxAmount / 2)}</span>
                    </div>
                    <div className="flex justify-between text-zinc-600 dark:text-zinc-400">
                      <span>SGST (State Tax 50%):</span>
                      <span className="font-bold text-zinc-900 dark:text-white">{formatCurrency(summary.taxAmount / 2)}</span>
                    </div>
                  </>
                )}

                <div className="flex justify-between border-b border-zinc-200 dark:border-zinc-800 pb-3 text-zinc-600 dark:text-zinc-400">
                  <span>Total Tax (GST):</span>
                  <span className="font-bold text-zinc-900 dark:text-white">{formatCurrency(summary.taxAmount)}</span>
                </div>
                {Math.abs(summary.roundOff) >= 0.005 && (
                  <div className="flex justify-between text-zinc-600 dark:text-zinc-400">
                    <span>Round Off:</span>
                    <span className="font-bold text-zinc-900 dark:text-white">{summary.roundOff > 0 ? '+ ' : '- '}{formatCurrency(Math.abs(summary.roundOff))}</span>
                  </div>
                )}
                <div className="flex justify-between items-baseline pt-2">
                  <span className="text-sm font-bold text-zinc-900 dark:text-white">Grand Total (INR):</span>
                  <span className="text-xl font-black text-emerald-600 dark:text-emerald-400">{formatCurrency(summary.totalAmount)}</span>
                </div>

                {/* Advance & Payment Settlement Selection */}
                {editingInvoiceId ? (
                  <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 space-y-3.5">
                    {/* Advance Status Card */}
                    <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 space-y-2 text-xs">
                      <div className="flex justify-between items-center text-zinc-700 dark:text-zinc-300">
                        <span className="font-semibold">{editingIsAdvance ? 'Advance Already Paid' : 'Amount Already Paid'}:</span>
                        <span className="font-bold text-emerald-600 dark:text-emerald-400 text-sm">
                          {formatCurrency(editingAdvancePaid)}
                        </span>
                      </div>
                      <div className="flex justify-between items-center text-zinc-700 dark:text-zinc-300">
                        <span className="font-semibold">Balance Remaining Due:</span>
                        <span className="font-bold text-amber-700 dark:text-amber-400 text-sm">
                          {formatCurrency(
                            Math.max(
                              0,
                              summary.totalAmount -
                                editingAdvancePaid -
                                (parseFloat(additionalAdvanceAmount as string) || 0)
                            )
                          )}
                        </span>
                      </div>
                      <p className="text-[10px] text-zinc-500 dark:text-zinc-400 italic">
                        * Balance automatically recalculates as you add/edit line items.
                      </p>
                    </div>

                    {/* Previous Installments Breakdown */}
                    {editingPaymentsHistory.length > 0 && (
                      <div className="space-y-1.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950/60 p-3 text-[11px]">
                        <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-1">
                          <span>Previous Installments ({editingPaymentsHistory.length}):</span>
                        </div>
                        {editingPaymentsHistory.map((p: any, idx: number) => {
                          const ordinal =
                            idx === 0
                              ? '1st Advance'
                              : idx === 1
                              ? '2nd Advance'
                              : idx === 2
                              ? '3rd Advance'
                              : `${idx + 1}th Installment`;
                          const pDate = p.date ? new Date(p.date).toLocaleDateString('en-IN') : '—';
                          return (
                            <div
                              key={p.id || idx}
                              className="flex justify-between items-center py-1 border-b border-zinc-200/60 dark:border-zinc-800/60 last:border-0 text-zinc-700 dark:text-zinc-300"
                            >
                              <span>
                                <strong className="text-zinc-900 dark:text-white">{ordinal}</strong>{' '}
                                ({pDate}){p.method ? ` • ${p.method}` : ''}
                              </span>
                              <span className="font-bold text-emerald-600 dark:text-emerald-400">
                                {formatCurrency(p.amount)}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* Record Additional Advance Payment (Optional) */}
                    {Math.max(0, summary.totalAmount - editingAdvancePaid) > 0 && (
                      <div className="rounded-xl border border-amber-500/20 bg-zinc-50 dark:bg-zinc-950 p-3 space-y-2.5">
                        <div className="flex justify-between items-center">
                          <label className="text-[10px] font-bold uppercase tracking-wider text-amber-600 dark:text-amber-400">
                            {editingIsAdvance ? 'Add New Advance Payment (Optional)' : 'Record Payment (Optional)'}
                          </label>
                          <button
                            type="button"
                            onClick={() =>
                              setAdditionalAdvanceAmount(
                                String(Math.max(0, summary.totalAmount - editingAdvancePaid))
                              )
                            }
                            className="text-[10px] font-bold text-amber-600 dark:text-amber-400 hover:underline cursor-pointer"
                          >
                            Fill Full Remaining
                          </button>
                        </div>
                        <div className="relative">
                          <span className="absolute left-3 top-2 text-zinc-400 text-xs font-bold">₹</span>
                          <input
                            type="number"
                            min="0"
                            max={Math.max(0, summary.totalAmount - editingAdvancePaid)}
                            value={additionalAdvanceAmount}
                            onChange={(e) => setAdditionalAdvanceAmount(e.target.value)}
                            placeholder="0.00"
                            className="w-full rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 pl-7 pr-3 py-1.5 text-xs font-bold text-zinc-900 dark:text-white focus:outline-hidden focus:border-amber-500"
                          />
                        </div>

                        {parseFloat(additionalAdvanceAmount) > 0 && (
                          <div className="space-y-2 pt-1 border-t border-zinc-200 dark:border-zinc-800 animate-in fade-in">
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="text-[9px] font-bold uppercase text-zinc-500 block mb-1">
                                  Date
                                </label>
                                <input
                                  type="date"
                                  value={additionalAdvanceDate}
                                  onChange={(e) => setAdditionalAdvanceDate(e.target.value)}
                                  className="w-full rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2 py-1 text-xs text-zinc-900 dark:text-white"
                                />
                              </div>
                              <div>
                                <label className="text-[9px] font-bold uppercase text-zinc-500 block mb-1">
                                  Mode
                                </label>
                                <select
                                  value={additionalPaymentMethod}
                                  onChange={(e) => setAdditionalPaymentMethod(e.target.value)}
                                  className="w-full rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2 py-1 text-xs text-zinc-900 dark:text-white"
                                >
                                  <option value="CASH">Cash</option>
                                  <option value="UPI">UPI</option>
                                  <option value="BANK_TRANSFER">Bank Transfer</option>
                                  <option value="CHEQUE">Cheque</option>
                                  <option value="CARD">Card</option>
                                </select>
                              </div>
                            </div>
                            <input
                              type="text"
                              placeholder="Ref No. / Notes (Optional)"
                              value={additionalPaymentRef}
                              onChange={(e) => setAdditionalPaymentRef(e.target.value)}
                              className="w-full rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2.5 py-1 text-xs text-zinc-900 dark:text-white"
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold text-zinc-700 dark:text-zinc-300 uppercase tracking-wider block">
                        Payment Collection
                      </span>
                      <span className="text-[10px] text-zinc-500 font-medium">Initial settlement</span>
                    </div>
                    
                    <div className="grid grid-cols-3 gap-1.5 p-1 bg-slate-100 dark:bg-zinc-950/70 border border-slate-200 dark:border-zinc-805 rounded-xl text-[11px] font-semibold text-center">
                      <button
                        type="button"
                        onClick={() => { setPaymentType('UNPAID'); setAdvanceAmount(''); }}
                        className={`py-1.5 px-2 rounded-lg transition font-semibold ${paymentType === 'UNPAID' ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white shadow-xs' : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200'}`}
                      >
                        Unpaid
                      </button>
                      <button
                        type="button"
                        onClick={() => { 
                          setPaymentType('ADVANCE'); 
                          if (!advanceAmount) setAdvanceAmount('');
                        }}
                        className={`py-1.5 px-2 rounded-lg transition font-semibold ${paymentType === 'ADVANCE' ? 'bg-amber-100 dark:bg-amber-500/20 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-500/30 shadow-xs' : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200'}`}
                      >
                        Advance
                      </button>
                      <button
                        type="button"
                        onClick={() => { setPaymentType('PAID'); setAdvanceAmount(summary.totalAmount); }}
                        className={`py-1.5 px-2 rounded-lg transition font-semibold ${paymentType === 'PAID' ? 'bg-emerald-100 dark:bg-emerald-500/20 text-emerald-800 dark:text-emerald-400 border border-emerald-300 dark:border-emerald-500/30 shadow-xs' : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200'}`}
                      >
                        Full Paid
                      </button>
                    </div>

                    {paymentType === 'ADVANCE' && (
                      <div className="space-y-2.5 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3">
                        <div>
                          <div className="flex justify-between items-center">
                            <label className="text-[10px] font-bold uppercase tracking-wider text-amber-400">
                              Advance Amount Received (₹) *
                            </label>
                            <span className="text-[10px] text-zinc-400">Max: {formatCurrency(summary.totalAmount)}</span>
                          </div>
                          <input
                            type="number"
                            min="0"
                            max={summary.totalAmount}
                            value={advanceAmount}
                            onChange={(e) => setAdvanceAmount(e.target.value)}
                            placeholder="e.g. 15000"
                            className="mt-1 block w-full rounded-lg border border-amber-500/30 bg-zinc-950 px-3 py-1.5 text-xs text-white focus:border-amber-400 focus:outline-hidden"
                          />
                        </div>

                        <div className="flex justify-between items-center text-[11px] pt-1.5 border-t border-amber-500/15">
                          <span className="text-zinc-400">Balance Remaining Due:</span>
                          <span className="font-bold text-amber-300">
                            {formatCurrency(Math.max(0, summary.totalAmount - (parseFloat(advanceAmount as string) || 0)))}
                          </span>
                        </div>
                      </div>
                    )}

                    {(paymentType === 'ADVANCE' || paymentType === 'PAID') && (
                      <div className="space-y-2 pt-1">
                        <div>
                          <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                            Payment Mode
                          </label>
                          <select
                            value={paymentMethod}
                            onChange={(e) => setPaymentMethod(e.target.value)}
                            className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-white focus:outline-hidden"
                          >
                            <option value="CASH">Cash</option>
                            <option value="UPI">UPI / QR</option>
                            <option value="BANK_TRANSFER">Bank Transfer / NEFT</option>
                            <option value="CARD">Debit / Credit Card</option>
                            <option value="OTHER">Cheque / Other</option>
                          </select>
                        </div>

                        <div>
                          <input
                            type="text"
                            value={paymentReference}
                            onChange={(e) => setPaymentReference(e.target.value)}
                            placeholder="Reference No. / Txn ID (Optional)"
                            className="block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-white focus:outline-hidden"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <button
                onClick={handleGenerateInvoice}
                disabled={submitting}
                className={`w-full flex items-center justify-center gap-2 rounded-xl py-3 text-sm font-semibold transition disabled:opacity-50 cursor-pointer ${
                  editingInvoiceId
                    ? parseFloat(additionalAdvanceAmount) >=
                      Math.max(0, summary.totalAmount - editingAdvancePaid)
                      ? 'bg-emerald-500 hover:bg-emerald-400 text-zinc-950 shadow-md shadow-emerald-500/15'
                      : 'bg-amber-500 hover:bg-amber-400 text-zinc-950 shadow-md shadow-amber-500/15'
                    : paymentType === 'ADVANCE'
                    ? 'bg-amber-500 hover:bg-amber-400 text-zinc-950 shadow-md shadow-amber-500/10'
                    : paymentType === 'PAID'
                    ? 'bg-emerald-500 hover:bg-emerald-400 text-zinc-950 shadow-md shadow-emerald-500/10'
                    : 'bg-emerald-500 hover:bg-emerald-400 text-zinc-950'
                }`}
              >
                {submitting ? (
                  <div className="h-5 w-5 animate-spin rounded-full border-2 border-zinc-950 border-t-transparent" />
                ) : (
                  <>
                    <Receipt className="h-4.5 w-4.5" />
                    <span>
                      {editingInvoiceId
                        ? parseFloat(additionalAdvanceAmount) >=
                            Math.max(0, summary.totalAmount - editingAdvancePaid) &&
                          Math.max(0, summary.totalAmount - editingAdvancePaid) > 0
                          ? editingIsAdvance ? `Settle & Convert to Final Tax Bill (₹0 Due)` : `Update Invoice & Mark Fully Paid`
                          : parseFloat(additionalAdvanceAmount) > 0
                          ? `Update Bill & Add ₹${additionalAdvanceAmount} ${editingIsAdvance ? 'Advance' : 'Payment'}`
                          : `Update ${editingIsAdvance ? 'Advance Bill' : 'Invoice'} #${editingInvoiceNumber}`
                        : paymentType === 'ADVANCE'
                        ? `Generate Advance Bill (${formatCurrency(parseFloat(advanceAmount as string) || 0)} Paid)`
                        : paymentType === 'PAID'
                        ? `Generate Completed Bill (Fully Paid)`
                        : `Generate Invoice (Unpaid)`}
                    </span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
      </FeatureGate>

      {/* Settle / Add Advance Installment Modal */}
      {showSettleModal && createdInvoice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl relative">
            <button
              onClick={() => setShowSettleModal(false)}
              className="absolute right-4 top-4 p-1 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-white transition"
            >
              <X className="h-5 w-5" />
            </button>
            
            <div className="flex items-center gap-3 mb-4">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-500/10 text-amber-400">
                <Wallet className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-base font-bold text-white">
                  {createdInvoice.isAdvance
                    ? `Add Advance Installment (${createdInvoice.payments?.length === 1 ? '2nd Advance' : createdInvoice.payments?.length === 2 ? '3rd Advance' : 'Next Advance'})`
                    : 'Settle Invoice Balance'}
                </h3>
                <p className="text-xs text-zinc-400">
                  Invoice: <span className="font-semibold text-zinc-200">{createdInvoice.invoiceNumber}</span>
                  {createdInvoice.isAdvance && (
                    <span className="ml-2 px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px] font-bold">
                      Advance Bill
                    </span>
                  )}
                </p>
              </div>
            </div>

            {/* Bill Summary */}
            <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 p-3.5 mb-3 space-y-1.5 text-xs">
              <div className="flex justify-between text-zinc-300">
                <span className="text-zinc-400">Client / Customer:</span>
                <span className="font-bold text-white">{createdInvoice.customer?.name}</span>
              </div>
              <div className="flex justify-between text-zinc-300">
                <span className="text-zinc-400">Total Bill Amount:</span>
                <span className="font-bold text-white">{formatCurrency(createdInvoice.totalAmount)}</span>
              </div>
              <div className="flex justify-between text-zinc-300">
                <span className="text-zinc-400">Already Paid / Advance:</span>
                <span className="font-bold text-emerald-400">{formatCurrency(createdInvoice.amountPaid)}</span>
              </div>
              <div className="flex justify-between pt-1.5 border-t border-amber-500/20 text-sm font-bold">
                <span className="text-amber-300">Current Balance Due:</span>
                <span className="text-amber-300 font-extrabold">{formatCurrency(createdInvoice.amountDue)}</span>
              </div>
            </div>

            {/* Existing Advance Installments History */}
            {createdInvoice.payments && createdInvoice.payments.length > 0 && (
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3 mb-3 space-y-1.5 max-h-36 overflow-y-auto">
                <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-400 block mb-1">
                  Recorded Advance History:
                </span>
                {createdInvoice.payments.map((p: any, idx: number) => {
                  const ordinal =
                    idx === 0
                      ? '1st Advance'
                      : idx === 1
                      ? '2nd Advance'
                      : idx === 2
                      ? '3rd Advance'
                      : `${idx + 1}th Advance`;
                  const dateFormatted = p.date
                    ? new Date(p.date).toLocaleDateString('en-IN', {
                        day: '2-digit',
                        month: 'short',
                        year: 'numeric',
                      })
                    : '';
                  return (
                    <div
                      key={p.id || idx}
                      className="flex justify-between items-center text-xs text-zinc-300 py-1 border-b border-zinc-800/60 last:border-0"
                    >
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-semibold text-white">{ordinal}:</span>
                        <span className="text-zinc-400">{dateFormatted}</span>
                        {p.method && (
                          <span className="text-[10px] bg-zinc-800 px-1.5 py-0.2 rounded text-zinc-300 font-mono">
                            {p.method}
                          </span>
                        )}
                        {p.referenceNo && (
                          <span className="text-[10px] text-zinc-500 font-mono truncate max-w-[120px]">
                            {p.referenceNo}
                          </span>
                        )}
                      </div>
                      <span className="font-bold text-emerald-400 shrink-0">
                        {formatCurrency(p.amount)}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}

            <form onSubmit={handleSettleRemaining} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                    {createdInvoice.isAdvance
                      ? `${createdInvoice.payments?.length === 1 ? '2nd Advance' : createdInvoice.payments?.length === 2 ? '3rd Advance' : 'New Advance'} (₹) *`
                      : 'Payment Amount (₹) *'}
                  </label>
                  <input
                    type="number"
                    step="any"
                    min="1"
                    max={createdInvoice.amountDue}
                    value={settleAmount}
                    onChange={(e) => setSettleAmount(e.target.value)}
                    placeholder="Enter amount"
                    required
                    className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-amber-400 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                    Payment Date *
                  </label>
                  <input
                    type="date"
                    value={settleDate}
                    onChange={(e) => setSettleDate(e.target.value)}
                    required
                    className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-amber-400 focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                  Payment Mode *
                </label>
                <select
                  value={settleMethod}
                  onChange={(e) => setSettleMethod(e.target.value)}
                  className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none"
                >
                  <option value="CASH">Cash</option>
                  <option value="UPI">UPI / QR Code</option>
                  <option value="BANK_TRANSFER">Bank Transfer / NEFT</option>
                  <option value="CARD">Debit / Credit Card</option>
                  <option value="OTHER">Cheque / Other</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                  Reference No. / Note (Optional)
                </label>
                <input
                  type="text"
                  value={settleRef}
                  onChange={(e) => setSettleRef(e.target.value)}
                  placeholder="e.g. UPI Ref / GPay / Cheque No."
                  className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none"
                />
              </div>

              {/* Live Settlement Math Breakdown */}
              {settleAmount && parseFloat(settleAmount as string) > 0 && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-2.5 space-y-1 text-xs">
                  <div className="flex justify-between text-zinc-400">
                    <span>This Installment:</span>
                    <span className="font-bold text-emerald-400">
                      +{formatCurrency(parseFloat(settleAmount as string) || 0)}
                    </span>
                  </div>
                  <div className="flex justify-between text-zinc-400">
                    <span>New Total Advance:</span>
                    <span className="font-bold text-white">
                      {formatCurrency(
                        Number(createdInvoice.amountPaid || 0) +
                          (parseFloat(settleAmount as string) || 0)
                      )}
                    </span>
                  </div>
                  <div className="flex justify-between font-bold pt-1 border-t border-zinc-800 text-amber-300">
                    <span>Balance Remaining:</span>
                    <span>
                      {formatCurrency(
                        Math.max(
                          0,
                          createdInvoice.amountDue -
                            (parseFloat(settleAmount as string) || 0)
                        )
                      )}
                    </span>
                  </div>
                  {Math.max(
                    0,
                    createdInvoice.amountDue -
                      (parseFloat(settleAmount as string) || 0)
                  ) === 0 && (
                    <p className="text-[11px] font-semibold text-emerald-400 pt-0.5">
                      🎉 Full balance settled! Final Tax Bill will be automatically generated.
                    </p>
                  )}
                </div>
              )}

              <div className="flex justify-end gap-3 pt-3 border-t border-zinc-800">
                <button
                  type="button"
                  onClick={() => setShowSettleModal(false)}
                  className="rounded-lg bg-zinc-800 hover:bg-zinc-700 px-4 py-2 text-xs font-semibold text-white border border-zinc-700"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={settling}
                  className="rounded-lg bg-emerald-500 hover:bg-emerald-400 px-5 py-2 text-xs font-bold text-zinc-950 transition disabled:opacity-50"
                >
                  {settling
                    ? 'Recording...'
                    : createdInvoice.isAdvance
                    ? `Save ${
                        createdInvoice.payments?.length === 1
                          ? '2nd Advance'
                          : createdInvoice.payments?.length === 2
                          ? '3rd Advance'
                          : 'Advance'
                      } Entry`
                    : 'Record Payment & Settle'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Add Customer Modal */}
      {showCustomerModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl relative">
            <button
              onClick={() => setShowCustomerModal(false)}
              className="absolute right-4 top-4 p-1 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-white transition"
            >
              <X className="h-5 w-5" />
            </button>
            <h3 className="text-lg font-bold text-white mb-4">Add New Customer</h3>
            <div className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">GSTIN Number (Optional)</label>
                <div className="flex gap-2 mt-1.5">
                  <input
                    type="text"
                    value={custForm.gstin}
                    onChange={(e) => setCustForm({ ...custForm, gstin: e.target.value })}
                    maxLength={15}
                    placeholder="e.g. 07AAAAA1111A1Z1"
                    className="block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white placeholder-zinc-650 focus:border-emerald-500 focus:outline-none uppercase"
                  />
                  <button
                    type="button"
                    onClick={handleCustGstSearch}
                    disabled={custGstLoading}
                    className="rounded-lg bg-zinc-800 hover:bg-zinc-700 px-3 py-2 text-xs font-semibold text-white border border-zinc-700 transition"
                  >
                    {custGstLoading ? 'Searching...' : 'Search'}
                  </button>
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">{L.party} Name *</label>
                <input
                  type="text"
                  value={custForm.name}
                  onChange={(e) => setCustForm({ ...custForm, name: e.target.value })}
                  className="mt-1.5 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none"
                  placeholder="e.g. Verma Enterprises"
                />
              </div>
              <div className="grid gap-4 grid-cols-2">
                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">Phone</label>
                  <input
                    type="text"
                    value={custForm.phone}
                    onChange={(e) => setCustForm({ ...custForm, phone: e.target.value })}
                    className="mt-1.5 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none"
                    placeholder="9876543210"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">Email</label>
                  <input
                    type="email"
                    value={custForm.email}
                    onChange={(e) => setCustForm({ ...custForm, email: e.target.value })}
                    className="mt-1.5 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none"
                    placeholder="client@mail.com"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">Address</label>
                <textarea
                  value={custForm.address}
                  onChange={(e) => setCustForm({ ...custForm, address: e.target.value })}
                  rows={2}
                  className="mt-1.5 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none"
                  placeholder="Full Address"
                />
              </div>
              <div className="flex justify-end gap-3 pt-2">
                <button
                  onClick={() => setShowCustomerModal(false)}
                  className="rounded-lg bg-zinc-800 hover:bg-zinc-700 px-4 py-2.5 text-xs font-semibold text-white border border-zinc-700 transition"
                >
                  Cancel
                </button>
                <button
                  onClick={handleSaveCustomer}
                  disabled={custSaving}
                  className="rounded-lg bg-emerald-500 hover:bg-emerald-400 px-4 py-2.5 text-xs font-semibold text-zinc-950 transition disabled:opacity-50"
                >
                  {custSaving ? 'Saving...' : 'Save Customer'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Add Product Modal */}
      {showProductModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl relative">
            <button
              onClick={() => {
                setShowProductModal(false);
                setActiveProductItemIndex(null);
              }}
              className="absolute right-4 top-4 p-1 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-white transition"
            >
              <X className="h-5 w-5" />
            </button>
            <h3 className="text-lg font-bold text-white mb-4">
              {isTravel ? 'Quick Add Tour Package / Service' : 'Quick Add Product'}
            </h3>
            <div className="space-y-4">
              <div className="grid gap-4 grid-cols-2">
                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                    {isTravel ? 'Package / Service Name *' : 'Product Name *'}
                  </label>
                  <input
                    type="text"
                    value={prodForm.name}
                    onChange={(e) => setProdForm({ ...prodForm, name: e.target.value })}
                    className="mt-1.5 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none"
                    placeholder="e.g. Wireless Mouse"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                    HSN/SAC Code <span className="text-zinc-600 font-normal lowercase">(optional)</span>
                  </label>
                  <input
                    type="text"
                    value={prodForm.hsnCode}
                    onChange={(e) => setProdForm({ ...prodForm, hsnCode: e.target.value })}
                    className="mt-1.5 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none"
                    placeholder="e.g. 39199090 (Optional)"
                  />
                </div>
              </div>
              <div className="grid gap-4 grid-cols-2">
                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                    {isTravel ? 'Package Price (INR) *' : 'Sales Price (INR) *'}
                  </label>
                  <input
                    type="text"
                    value={prodForm.salesPrice}
                    onChange={(e) => {
                      const val = e.target.value.replace(/[^0-9.]/g, '');
                      const parts = val.split('.');
                      if (parts.length > 2) return;
                      setProdForm({ ...prodForm, salesPrice: val as any });
                    }}
                    className="mt-1.5 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500"
                    placeholder="e.g. 150"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">GST Rate (%)</label>
                  <select
                    value={prodForm.taxRate}
                    onChange={(e) => setProdForm({ ...prodForm, taxRate: parseFloat(e.target.value) || 0 })}
                    className="mt-1.5 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2.5 text-sm text-white focus:outline-none focus:border-emerald-500"
                  >
                    <option value="0">0% (Exempt)</option>
                    <option value="5">5%</option>
                    <option value="12">12%</option>
                    <option value="18">18%</option>
                    <option value="28">28%</option>
                  </select>
                </div>
              </div>
              <div className="grid gap-4 grid-cols-2">
                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">Unit</label>
                  <select
                    value={prodForm.unit}
                    onChange={(e) => setProdForm({ ...prodForm, unit: e.target.value })}
                    className="mt-1.5 block w-full rounded-lg border border-zinc-805 bg-zinc-950 px-3 py-2.5 text-sm text-white focus:outline-none focus:border-emerald-500"
                  >
                    {isTravel ? (
                      <>
                        <option value="PACK">PACK (Tour Package)</option>
                        <option value="PERSON">PER PERSON</option>
                        <option value="TRIP">TRIP</option>
                        <option value="DAYS">DAYS / NIGHTS</option>
                        <option value="PCS">PCS</option>
                      </>
                    ) : (
                      <>
                        <option value="PCS">PCS</option>
                        <option value="SQFT">SQFT (Square Feet)</option>
                        <option value="SQIN">SQIN (Square Inches)</option>
                        <option value="SQMTR">SQMTR (Square Meters)</option>
                        <option value="RFT">RFT (Running Feet)</option>
                        <option value="RMTR">RMTR (Running Meter)</option>
                        <option value="BOX">BOX</option>
                        <option value="KG">KG</option>
                        <option value="LTR">LTR</option>
                        <option value="MTR">MTR</option>
                      </>
                    )}
                  </select>
                </div>
                {!isTravel ? (
                  <div>
                    <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">Stock Qty</label>
                    <input
                      type="text"
                      value={prodForm.stock}
                      onChange={(e) => {
                        const val = e.target.value.replace(/[^0-9.]/g, '');
                        setProdForm({ ...prodForm, stock: val as any });
                      }}
                      className="mt-1.5 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500"
                      placeholder="e.g. 50"
                    />
                  </div>
                ) : (
                  <div>
                    <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">Service Mode</label>
                    <div className="mt-1.5 px-3 py-2.5 rounded-lg border border-emerald-500/20 bg-emerald-500/5 text-xs text-emerald-400 font-semibold flex items-center gap-1.5">
                      <span>✈️ Tour Package / No Stock Limit</span>
                    </div>
                  </div>
                )}
              </div>
              <div className="flex justify-end gap-3 pt-2">
                <button
                  onClick={() => {
                    setShowProductModal(false);
                    setActiveProductItemIndex(null);
                  }}
                  className="rounded-lg bg-zinc-800 hover:bg-zinc-700 px-4 py-2.5 text-xs font-semibold text-white border border-zinc-700 transition"
                >
                  Cancel
                </button>
                <button
                  onClick={handleSaveProduct}
                  disabled={prodSaving}
                  className="rounded-lg bg-emerald-500 hover:bg-emerald-400 px-4 py-2.5 text-xs font-semibold text-zinc-950 transition disabled:opacity-50"
                >
                  {prodSaving ? 'Saving...' : 'Save Product'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {renderTemplateModal()}
    </SidebarLayout>
  );
}

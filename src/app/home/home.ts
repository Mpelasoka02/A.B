import { Component, OnInit, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { formatPhone, normalizePhoneDigits, whatsAppChatUrl } from '../phone.util';

interface Product {
  id: string;
  name: string;
  category: string;
  price: string;
  discountPrice?: string;
  image: string;
  description?: string;
  available?: boolean;
}

interface CartItem {
  product: Product;
  qty: number;
}

interface OrderResponse {
  ok: boolean;
  orderId: string;
  message: string;
}

@Component({
  selector: 'app-home',
  imports: [FormsModule],
  templateUrl: './home.html',
  styleUrl: './home.css',
})
export class Home implements OnInit {
  protected readonly year = new Date().getFullYear();
  protected readonly contactNumbers = ['+255 748 201 020', '+255 666 822 266'];
  protected readonly contactWhatsAppLinks = ['https://wa.me/255748201020', 'https://wa.me/255666822266'];

  // Direct WhatsApp chat: country code + digits only in the wa.me path (never an "@" or JID suffix).
  protected whatsAppChatLink(number: string, text = ''): string {
    return whatsAppChatUrl(number, '255748201020', text);
  }

  protected contactWhatsAppMessage(): string {
    return 'Habari A.B Hair & Cosmetics, nahitaji msaada kuhusu bidhaa zenu.';
  }

  protected readonly instagramHandle = '@a_b.hair_and_cosmetis';
  protected readonly instagramUrl = 'https://www.instagram.com/a_b.hair_and_cosmetis/';

  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));

  // Keep the prerendered IDs/order in sync with the live catalogue so hydration
  // reuses the same <img> elements instead of reloading every product photo.
  private readonly fallbackProducts: Product[] = [
    { id: '5ca8a7c9-4c30-4432-9adb-35746245f81c', name: 'Lip & Face Essentials', category: 'Cosmetics', price: 'TSh 15,000', discountPrice: 'TSh 12500', image: '/products/v2/lip-face.webp', description: 'Lip & Face Essentials', available: true },
    { id: '234c8511-1b0a-48db-b86a-ba959bc347ce', name: 'Glow Beauty Set', category: 'Cosmetics', price: 'TSh 25,000', discountPrice: 'TSh 13000', image: '/products/v2/glow-beauty.webp', description: 'Everyday beauty essentials', available: true },
    { id: 'e8a0a7ca-ed76-4e68-baab-c2602c474f88', name: 'Body Wave Bundles', category: 'Hair', price: 'TSh 60,000', image: '/products/v2/body-wave.webp', description: 'Soft body wave bundles', available: true },
    { id: '92c304d6-4837-4d8d-b125-9c76527ded60', name: 'Lace Front Wig', category: 'Wigs', price: 'TSh 85,000', image: '/products/v2/lace-front-wig.webp', description: 'Natural looking lace front wig', available: true },
  ];

  protected readonly products = signal<Product[]>(this.fallbackProducts);
  protected readonly selectedProduct = signal<Product | null>(null);
  protected readonly selectedCategory = signal('All');
  protected readonly sortOption = signal<'featured' | 'price-low' | 'price-high' | 'name'>('featured');
  protected readonly searchQuery = signal('');

  protected readonly cartItems = signal<CartItem[]>([]);
  protected readonly cartOpen = signal(false);
  protected readonly checkoutOpen = signal(false);
  protected readonly selectedQty = signal(1);

  protected readonly submitting = signal(false);
  protected readonly orderSuccess = signal<{ orderId: string; name: string; phone: string; product: string; waUrl: string; csv: string; fileName: string } | null>(null);
  protected readonly orderError = signal('');
  protected readonly cartNotice = signal('');
  protected readonly justAddedId = signal<string | null>(null);
  private cartNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private justAddedTimer: ReturnType<typeof setTimeout> | null = null;


  protected orderForm = {
    customerName: '',
    phone: '',
    email: '',
    product: '',
    quantity: 1,
    sizeLength: '',
    color: '',
    deliveryMethod: 'Pickup' as 'Pickup' | 'Delivery',
    address: '',
  };



  protected readonly categories = () => {
    const cats = Array.from(new Set(this.products().map((p) => p.category).filter(Boolean)));
    return ['All', ...cats];
  };

  protected readonly filteredProducts = () => {
    const cat = this.selectedCategory();
    const q = this.searchQuery().trim().toLowerCase();
    return this.products().filter((p) => {
      const matchesCat = cat === 'All' || p.category === cat;
      const hay = `${p.name} ${p.category} ${p.description || ''}`.toLowerCase();
      const matchesQ = !q || hay.includes(q);
      return matchesCat && matchesQ;
    });
  };

  protected readonly sortedProducts = () => {
    const list = [...this.filteredProducts()];
    const parsePrice = (v: string) => Number(String(v || '').replace(/[^0-9.]/g, '')) || 0;
    const effective = (p: Product) => parsePrice(p.discountPrice || p.price);
    switch (this.sortOption()) {
      case 'price-low': return list.sort((a, b) => effective(a) - effective(b));
      case 'price-high': return list.sort((a, b) => effective(b) - effective(a));
      case 'name': return list.sort((a, b) => a.name.localeCompare(b.name));
      default: return list;
    }
  };

  protected readonly cartCount = () => this.cartItems().reduce((sum, i) => sum + i.qty, 0);
  protected readonly cartSubtotal = () => this.cartItems().reduce((sum, i) => sum + (this.priceNumber(this.effectivePrice(i.product)) * i.qty), 0);

  constructor(private http: HttpClient) {}

  ngOnInit(): void {
    if (!this.isBrowser) return;
    this.loadCart();
    this.loadProducts();
  }

  protected loadProducts(): void {
    this.http.get<any>('/api/products').subscribe({
      next: (res) => {
        const products = Array.isArray(res) ? res : (res?.products ?? []);
        if (Array.isArray(products) && products.length > 0) this.products.set(products);
      },
      error: () => {
        // Keep fallback products visible so the shop never looks empty.
      },
    });
  }

  protected openProduct(product: Product): void { this.selectedQty.set(1); this.selectedProduct.set(product); }
  protected closeProduct(): void { this.selectedProduct.set(null); }
  protected addSelectedToCart(): void {
    const p = this.selectedProduct();
    if (p && this.isAvailable(p)) { this.addToCart(p, this.selectedQty()); this.closeProduct(); }
  }
  protected setSelectedQty(raw: string | number): void {
    const n = Math.floor(Number(raw));
    if (Number.isFinite(n) && n >= 1) this.selectedQty.set(Math.min(99, n));
  }

  protected effectivePrice(product: Product): string {
    return (product.discountPrice || '').trim() || product.price;
  }

  protected hasDiscount(product: Product): boolean {
    return !!(product.discountPrice || '').trim() && this.priceNumber(product.discountPrice || '') > 0;
  }

  protected discountPercent(product: Product): number {
    const price = this.priceNumber(product.price);
    const discount = this.priceNumber(product.discountPrice || '');
    return price > 0 && discount > 0 && discount < price ? Math.round((1 - discount / price) * 100) : 0;
  }

  protected displayPrice(price: string): string {
    const n = this.priceNumber(price);
    return n ? this.formatNumber(n) : String(price || '').replace(/^TSh\s*/i, '');
  }

  protected formatNumber(n: number): string {
    return n.toLocaleString('en-US');
  }

  private priceNumber(price: string): number {
    return Number(String(price || '').replace(/[^0-9.]/g, '')) || 0;
  }

  protected isAvailable(product: Product): boolean {
    return product.available !== false;
  }

  protected addToCart(product: Product, qty = 1): void {
    if (!this.isAvailable(product)) {
      this.showCartNotice(`${product.name} is currently unavailable`);
      return;
    }
    const addQty = Math.min(99, Math.max(1, Math.floor(Number(qty) || 1)));
    const items = this.cartItems();
    const existing = items.find((i) => i.product.id === product.id);
    if (existing) {
      this.cartItems.set(items.map((i) => i.product.id === product.id ? { ...i, qty: Math.min(99, i.qty + addQty) } : i));
      this.showCartNotice(`${product.name} quantity updated in cart`);
    } else {
      this.cartItems.set([...items, { product, qty: addQty }]);
      this.showCartNotice(`${product.name} added to cart`);
    }
    this.persistCart();
    this.justAddedId.set(product.id);
    if (this.justAddedTimer) clearTimeout(this.justAddedTimer);
    if (this.isBrowser) {
      this.justAddedTimer = setTimeout(() => this.justAddedId.set(null), 1600);
    }
    // Keep shopping flow smooth: don't force-open cart so customer can add more items.
  }

  protected showCartNotice(message: string): void {
    this.cartNotice.set(message);
    if (this.cartNoticeTimer) clearTimeout(this.cartNoticeTimer);
    if (this.isBrowser) {
      this.cartNoticeTimer = setTimeout(() => this.cartNotice.set(''), 1600);
    }
  }

  protected increaseQty(productId: string): void {
    this.cartItems.set(this.cartItems().map((i) => i.product.id === productId ? { ...i, qty: i.qty + 1 } : i));
    this.persistCart();
  }

  protected decreaseQty(productId: string): void {
    this.cartItems.set(this.cartItems().flatMap((i) => {
      if (i.product.id !== productId) return [i];
      return i.qty > 1 ? [{ ...i, qty: i.qty - 1 }] : [];
    }));
    this.persistCart();
  }

  protected setQty(productId: string, raw: string | number): void {
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n) || n < 1) return;
    const qty = Math.min(99, n);
    this.cartItems.set(this.cartItems().map((i) => i.product.id === productId ? { ...i, qty } : i));
    this.persistCart();
  }

  protected removeFromCart(productId: string): void {
    this.cartItems.set(this.cartItems().filter((i) => i.product.id !== productId));
    this.persistCart();
  }

  protected itemLineTotal(item: CartItem): number {
    return this.priceNumber(this.effectivePrice(item.product)) * item.qty;
  }

  protected openCart(): void { this.cartOpen.set(true); this.checkoutOpen.set(false); }
  protected closeCart(): void { this.cartOpen.set(false); }

  protected openCheckout(): void {
    if (this.cartItems().length === 0) { this.cartOpen.set(true); return; }
    this.orderError.set('');
    this.orderSuccess.set(null);
    this.syncOrderProductFromCart();
    this.cartOpen.set(false);
    this.checkoutOpen.set(true);
  }
  protected closeCheckout(): void { this.checkoutOpen.set(false); }

  private syncOrderProductFromCart(): void {
    const items = this.cartItems();
    if (!items.length) return;
    this.orderForm.product = items.map((i) => `${i.product.name} x${i.qty}`).join(', ');
    this.orderForm.quantity = items.reduce((s, i) => s + i.qty, 0);
  }

  protected resetAfterSuccess(): void {
    this.orderSuccess.set(null);
    this.checkoutOpen.set(false);
    this.cartOpen.set(false);
  }


  protected submitOrder(): void {
    this.orderError.set('');
    if (this.cartItems().length === 0) { this.orderError.set('Your cart is empty.'); return; }
    this.syncOrderProductFromCart();

    const { customerName, phone, email, product } = this.orderForm;
    const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((email || '').trim());
    if (!customerName.trim() || !phone.trim() || !email.trim() || !product.trim()) {
      this.orderError.set('Please fill in your name, WhatsApp number, email, and make sure your cart has items.');
      return;
    }
    if (!emailOk) {
      this.orderError.set('Please enter a valid email address for your receipt.');
      return;
    }
    const normalizedPhone = formatPhone(phone);
    if (!normalizePhoneDigits(phone)) {
      this.orderError.set('Please enter a valid WhatsApp number with country code (e.g. 0712 345 678 or +255 712 345 678).');
      return;
    }
    if (this.orderForm.deliveryMethod === 'Delivery' && !this.orderForm.address.trim()) {
      this.orderError.set('Please enter a delivery address.');
      return;
    }

    const paymentMethod = 'To be confirmed';

    const items = this.cartItems().map((i) => ({
      name: i.product.name,
      qty: i.qty,
      price: this.effectivePrice(i.product),
      image: i.product.image,
      category: i.product.category,
      lineTotal: this.itemLineTotal(i),
    }));
    // Keep cart metadata internally (not a user-facing note).
    const meta = {
      ab_cart: {
        items,
        subtotal: this.cartSubtotal(),
        payment: paymentMethod,
        paymentNumber: '',
      },
    };
    const payload = {
      ...this.orderForm,
      phone: normalizedPhone,
      quantity: Math.max(1, Number(this.orderForm.quantity) || 1),
      note: JSON.stringify(meta),
    };

    const buildWhatsAppOrder = (orderId = '') => {
      const ref = orderId ? orderId.slice(0, 8).toUpperCase() : 'PENDING';
      const date = new Date().toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
      const total = this.cartSubtotal();
      const csvEscape = (v: unknown): string => {
        const s = String(v ?? '');
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const header = ['invoice_no', 'date', 'customer_name', 'phone', 'email', 'delivery', 'address', 'item', 'qty', 'unit_price', 'line_total_tsh', 'order_total_tsh', 'payment_method', 'payment_phone', 'payment_status'];
      const rows = items.map((it) => [
        `AB-${ref}`,
        date,
        customerName.trim(),
        normalizedPhone,
        this.orderForm.email?.trim() || '',
        this.orderForm.deliveryMethod,
        this.orderForm.address?.trim() || '',
        it.name,
        it.qty,
        it.price,
        it.lineTotal,
        total,
        paymentMethod,
        '',
        'Pending',
      ]);
      const csv = [header.join(','), ...rows.map((r) => r.map(csvEscape).join(','))].join('\n');
      const message = [
        'Habari A.B Hair & Cosmetics, nimeweka oda kupitia website.',
        `Jina: ${customerName.trim()}`,
        `Simu: ${normalizedPhone}`,
        `Oda: ${product}`,
        `Jumla: TSh ${this.formatNumber(total)}`,
        `Delivery: ${this.orderForm.deliveryMethod}`,
        this.orderForm.address?.trim() ? `Address: ${this.orderForm.address.trim()}` : '',
        `Ref: AB-${ref}`,
        'Tafadhali thibitisheni oda yangu. Asante.',
      ].filter(Boolean).join('\n');
      return {
        csv,
        fileName: `AB-order-${ref}.csv`,
        waUrl: this.whatsAppChatLink(this.contactNumbers[0], message),
      };
    };

    this.submitting.set(true);

    // Save to admin (best effort) then show WhatsApp send button.
    this.http.post<OrderResponse>('/api/orders', payload).subscribe({
      next: (res) => {
        this.submitting.set(false);
        const wa = buildWhatsAppOrder(res.orderId);
        this.orderSuccess.set({ orderId: res.orderId, name: this.orderForm.customerName, phone: normalizedPhone, product: this.orderForm.product, waUrl: wa.waUrl, csv: wa.csv, fileName: wa.fileName });
        this.cartItems.set([]);
        this.persistCart();
        this.orderForm = { customerName: '', phone: '', email: '', product: '', quantity: 1, sizeLength: '', color: '', deliveryMethod: 'Pickup', address: '' };
      },
      error: () => {
        this.submitting.set(false);
        // Still allow WhatsApp sending so the order is not lost.
        const wa = buildWhatsAppOrder('');
        this.orderSuccess.set({ orderId: '', name: customerName, phone: normalizedPhone, product, waUrl: wa.waUrl, csv: wa.csv, fileName: wa.fileName });
        this.cartItems.set([]);
        this.persistCart();
        this.orderForm = { customerName: '', phone: '', email: '', product: '', quantity: 1, sizeLength: '', color: '', deliveryMethod: 'Pickup', address: '' };
      },
    });
  }



  protected sendOrderToWhatsApp(): void {
    const success = this.orderSuccess();
    if (!success?.waUrl || !this.isBrowser) return;
    window.open(success.waUrl, '_blank', 'noopener');
  }

  protected downloadOrderCsv(): void {
    const success = this.orderSuccess();
    if (!success?.csv || !this.isBrowser) return;
    const blob = new Blob([success.csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = success.fileName || 'order.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  protected onImageError(event: Event): void {
    const img = event.target as HTMLImageElement | null;
    if (!img || img.dataset['fallbackApplied'] === '1') return;
    img.dataset['fallbackApplied'] = '1';
    img.src = 'data:image/svg+xml;utf8,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1100" viewBox="0 0 900 1100"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#f3ece7"/><stop offset="100%" stop-color="#e3d4ca"/></linearGradient></defs><rect width="900" height="1100" fill="url(#g)"/><circle cx="450" cy="470" r="92" fill="none" stroke="#b89a90" stroke-width="6"/><path d="M360 650c20-66 64-100 90-100s70 34 90 100" fill="none" stroke="#b89a90" stroke-width="6" stroke-linecap="round"/><text x="450" y="790" text-anchor="middle" font-family="Georgia,serif" font-size="42" fill="#7a5a4e">A.B Hair &amp; Cosmetics</text></svg>`);
  }

  private persistCart(): void {
    if (!this.isBrowser) return;
    try { localStorage.setItem('ab_cart', JSON.stringify(this.cartItems())); } catch {}
  }

  private loadCart(): void {
    if (!this.isBrowser) return;
    try {
      const raw = localStorage.getItem('ab_cart');
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) this.cartItems.set(parsed.filter((x) => x?.product?.id && x?.qty > 0));
    } catch {}
  }
}

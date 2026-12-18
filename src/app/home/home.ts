import { Component, OnInit, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';

interface Product {
  id: string;
  name: string;
  category: string;
  price: string;
  image: string;
  description?: string;
  note?: string;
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
  protected readonly whatsappDisplay = '0754470817';
  protected readonly whatsappNumber = '255754470817';
  protected readonly contactNumbers = ['+255 748 201 020', '+255 666 822 266'];
  protected readonly contactWhatsAppLinks = ['https://wa.me/255748201020', 'https://wa.me/255666822266'];
  protected readonly paymentNumbers = { mixx: '0754470817', airtel: '0754470817', mpesa: '0754470817' };
  protected readonly instagramHandle = '@a_b.hair_and_cosmetis';
  protected readonly instagramUrl = 'https://www.instagram.com/a_b.hair_and_cosmetis/';

  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));

  private readonly fallbackProducts: Product[] = [
    { id: 'local-1', name: 'Lace Front Wig', category: 'Wigs', price: 'TSh 85,000', image: 'https://images.unsplash.com/photo-1522337360788-8b13dee7a37e?q=65&w=650&auto=format&fit=crop', description: 'Natural looking lace front wig', note: 'Natural finish' },
    { id: 'local-2', name: 'Body Wave Bundles', category: 'Hair', price: 'TSh 60,000', image: 'https://images.unsplash.com/photo-1519699047748-de8e457a634e?q=65&w=650&auto=format&fit=crop', description: 'Soft body wave bundles', note: 'Soft & full' },
    { id: 'local-3', name: 'Glow Beauty Set', category: 'Cosmetics', price: 'TSh 25,000', image: 'https://images.unsplash.com/photo-1522337660859-02fbefca4702?q=65&w=650&auto=format&fit=crop', description: 'Everyday beauty essentials', note: 'Everyday glow' },
    { id: 'local-4', name: 'Lip & Face Essentials', category: 'Cosmetics', price: 'TSh 15,000', image: 'https://images.unsplash.com/photo-1631214524020-7e18db9a8f92?q=65&w=650&auto=format&fit=crop', description: 'Lip and face beauty products', note: 'Customer favourite' },
  ];

  protected readonly products = signal<Product[]>(this.fallbackProducts);
  protected readonly selectedProduct = signal<Product | null>(null);
  protected readonly selectedCategory = signal('All');
  protected readonly sortOption = signal<'featured' | 'price-low' | 'price-high' | 'name'>('featured');
  protected readonly searchQuery = signal('');

  protected readonly cartItems = signal<CartItem[]>([]);
  protected readonly cartOpen = signal(false);
  protected readonly checkoutOpen = signal(false);

  protected readonly submitting = signal(false);
  protected readonly orderSuccess = signal<{ orderId: string; name: string; product: string; paid?: boolean; message?: string } | null>(null);
  protected readonly orderError = signal('');
  protected readonly cartNotice = signal('');
  protected readonly justAddedId = signal<string | null>(null);
  private cartNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private justAddedTimer: ReturnType<typeof setTimeout> | null = null;

  protected readonly paymentMethod = signal<'mixx' | 'airtel' | 'mpesa' | 'cash'>('mixx');
  protected readonly azampayEnabled = signal(false);
  protected readonly paymentState = signal<'idle' | 'waiting' | 'paid' | 'failed'>('idle');
  protected readonly paymentMessage = signal('');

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
    note: '',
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
      const hay = `${p.name} ${p.category} ${p.description || ''} ${p.note || ''}`.toLowerCase();
      const matchesQ = !q || hay.includes(q);
      return matchesCat && matchesQ;
    });
  };

  protected readonly sortedProducts = () => {
    const list = [...this.filteredProducts()];
    const parsePrice = (v: string) => Number(String(v || '').replace(/[^0-9.]/g, '')) || 0;
    switch (this.sortOption()) {
      case 'price-low': return list.sort((a, b) => parsePrice(a.price) - parsePrice(b.price));
      case 'price-high': return list.sort((a, b) => parsePrice(b.price) - parsePrice(a.price));
      case 'name': return list.sort((a, b) => a.name.localeCompare(b.name));
      default: return list;
    }
  };

  protected readonly cartCount = () => this.cartItems().reduce((sum, i) => sum + i.qty, 0);
  protected readonly cartSubtotal = () => this.cartItems().reduce((sum, i) => sum + (this.priceNumber(i.product.price) * i.qty), 0);

  constructor(private http: HttpClient) {}

  ngOnInit(): void {
    if (!this.isBrowser) return;
    this.loadCart();
    this.loadProducts();
    this.loadPaymentConfig();
  }

  protected loadPaymentConfig(): void {
    this.http.get<any>('/api/payments/azampay/config').subscribe({
      next: (res) => this.azampayEnabled.set(!!res?.enabled),
      error: () => this.azampayEnabled.set(false),
    });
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

  protected openProduct(product: Product): void { this.selectedProduct.set(product); }
  protected closeProduct(): void { this.selectedProduct.set(null); }
  protected addSelectedToCart(): void { const p = this.selectedProduct(); if (p) { this.addToCart(p); this.closeProduct(); } }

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

  protected addToCart(product: Product): void {
    const items = this.cartItems();
    const existing = items.find((i) => i.product.id === product.id);
    if (existing) {
      this.cartItems.set(items.map((i) => i.product.id === product.id ? { ...i, qty: i.qty + 1 } : i));
    } else {
      this.cartItems.set([...items, { product, qty: 1 }]);
    }
    this.persistCart();
    this.showCartNotice(`${product.name} added to cart`);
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
      this.cartNoticeTimer = setTimeout(() => this.cartNotice.set(''), 2600);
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

  protected removeFromCart(productId: string): void {
    this.cartItems.set(this.cartItems().filter((i) => i.product.id !== productId));
    this.persistCart();
  }

  protected itemLineTotal(item: CartItem): number {
    return this.priceNumber(item.product.price) * item.qty;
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
    const noteParts = items.map((i) => `${i.product.name} (${i.product.price}) x${i.qty}`);
    if (!this.orderForm.note) this.orderForm.note = noteParts.join('; ');
  }

  protected resetAfterSuccess(): void {
    this.orderSuccess.set(null);
    this.checkoutOpen.set(false);
    this.cartOpen.set(false);
  }


  private prepareCheckout(viaAzampay = false): { payload: any; waUrl: string } | null {
    this.orderError.set('');
    if (this.cartItems().length === 0) { this.orderError.set('Your cart is empty.'); return null; }
    this.syncOrderProductFromCart();

    const { customerName, phone, product } = this.orderForm;
    if (!customerName.trim() || !phone.trim() || !product.trim()) {
      this.orderError.set('Please fill in your name, phone number, and make sure your cart has items.');
      return null;
    }
    if (this.orderForm.deliveryMethod === 'Delivery' && !this.orderForm.address.trim()) {
      this.orderError.set('Please enter a delivery address.');
      return null;
    }

    const items = this.cartItems().map((i) => ({
      name: i.product.name,
      qty: i.qty,
      price: i.product.price,
      image: i.product.image,
      category: i.product.category,
      lineTotal: this.itemLineTotal(i),
    }));
    const payment = this.paymentLabel(this.paymentMethod());
    const paymentNumber = viaAzampay ? '' : this.paymentNumber(this.paymentMethod());
    const meta = {
      ab_cart: {
        items,
        subtotal: this.cartSubtotal(),
        payment: viaAzampay ? `${payment} (AzamPay)` : payment,
        paymentNumber,
        customerNote: this.orderForm.note?.trim() || '',
      },
    };
    const payload = {
      ...this.orderForm,
      quantity: Math.max(1, Number(this.orderForm.quantity) || 1),
      note: JSON.stringify(meta),
    };

    const lines: string[] = [];
    lines.push('Hello A.B Hair & Cosmetics, I would like to place an order.');
    lines.push('');
    lines.push('Name: ' + customerName.trim());
    lines.push('Phone: ' + phone.trim());
    if (this.orderForm.email?.trim()) lines.push('Email: ' + this.orderForm.email.trim());
    lines.push('Delivery: ' + this.orderForm.deliveryMethod + (this.orderForm.address?.trim() ? ' - ' + this.orderForm.address.trim() : ''));
    lines.push('Payment: ' + payment + (viaAzampay ? ' via AzamPay' : (paymentNumber ? ' (' + paymentNumber + ')' : '')));
    lines.push('');
    lines.push('Order:');
    for (const it of items) lines.push('- ' + it.name + ' x' + it.qty + ' (' + it.price + ')');
    lines.push('');
    lines.push('Total: TSh ' + this.formatNumber(this.cartSubtotal()));
    if (this.orderForm.note?.trim()) lines.push('Note: ' + this.orderForm.note.trim());
    if (viaAzampay) lines.push('Nimetuma ombi la malipo kupitia AzamPay; nangoja uthibitisho.');
    const waUrl = 'https://wa.me/' + this.whatsappNumber + '?text=' + encodeURIComponent(lines.join('\n'));
    return { payload, waUrl };
  }

  private finishOrderSuccess(orderId: string, waUrl: string, paid = false): void {
    this.submitting.set(false);
    this.orderSuccess.set({
      orderId,
      name: this.orderForm.customerName,
      product: this.orderForm.product,
      paid,
      message: paid ? 'Payment received. Thank you!' : undefined,
    });
    this.cartItems.set([]);
    this.persistCart();
    this.orderForm = { customerName: '', phone: '', email: '', product: '', quantity: 1, sizeLength: '', color: '', deliveryMethod: 'Pickup', address: '', note: '' };
    if (this.isBrowser) window.open(waUrl, '_blank');
  }

  protected submitOrder(): void {
    const prepared = this.prepareCheckout();
    if (!prepared) return;
    this.paymentState.set('idle');
    this.paymentMessage.set('');
    this.submitting.set(true);
    // Save to admin (best effort) then send customer to WhatsApp.
    this.http.post<OrderResponse>('/api/orders', prepared.payload).subscribe({
      next: (res) => this.finishOrderSuccess(res.orderId, prepared.waUrl),
      // Still send to WhatsApp if saving fails so the order is not lost.
      error: () => this.finishOrderSuccess('', prepared.waUrl),
    });
  }

  protected payWithAzampay(): void {
    const prepared = this.prepareCheckout(true);
    if (!prepared) return;
    if (!this.azampayEnabled()) {
      this.orderError.set('AzamPay is not available yet. Please use manual payment.');
      return;
    }
    this.paymentState.set('waiting');
    this.paymentMessage.set('Sending payment request...');
    this.submitting.set(true);
    const body = { ...prepared.payload, amount: this.cartSubtotal(), method: this.paymentMethod() };
    this.http.post<any>('/api/payments/azampay/checkout', body).subscribe({
      next: (res) => {
        this.finishOrderSuccess(String(res?.orderId || ''), prepared.waUrl);
        this.paymentMessage.set(res?.message || 'Payment request sent. Check your phone and enter your PIN.');
        this.pollPaymentStatus(String(res?.externalId || ''));
      },
      error: (err) => {
        this.submitting.set(false);
        this.paymentState.set('failed');
        this.paymentMessage.set('');
        this.orderError.set(err?.error?.message || 'Could not start AzamPay payment. Please try again or pay manually.');
      },
    });
  }

  private pollPaymentStatus(externalId: string, attempt = 0): void {
    if (!externalId) return;
    if (attempt >= 40) {
      this.paymentState.set('failed');
      this.paymentMessage.set('Payment is still pending. Check your phone or contact us on WhatsApp.');
      return;
    }
    this.http.get<any>('/api/payments/azampay/status', { params: { externalId } }).subscribe({
      next: (res) => {
        if (res?.status === 'success') {
          this.paymentState.set('paid');
          this.paymentMessage.set('Payment received. Thank you!');
          const success = this.orderSuccess();
          if (success) this.orderSuccess.set({ ...success, paid: true, message: 'Payment received. Thank you!' });
          return;
        }
        if (res?.status === 'failed') {
          this.paymentState.set('failed');
          this.paymentMessage.set(res.message || 'Payment failed. Please try again.');
          return;
        }
        this.schedulePaymentPoll(externalId, attempt);
      },
      error: () => this.schedulePaymentPoll(externalId, attempt),
    });
  }

  private schedulePaymentPoll(externalId: string, attempt: number): void {
    if (!this.isBrowser) return;
    setTimeout(() => this.pollPaymentStatus(externalId, attempt + 1), 3000);
  }

  protected paymentLabel(method: 'mixx' | 'airtel' | 'mpesa' | 'cash'): string {
    if (method === 'mixx') return 'Mixx by Yas';
    if (method === 'airtel') return 'Airtel Money';
    if (method === 'mpesa') return 'M-Pesa';
    return 'Cash';
  }

  protected paymentNumber(method: 'mixx' | 'airtel' | 'mpesa' | 'cash'): string {
    if (method === 'mixx') return this.paymentNumbers.mixx;
    if (method === 'airtel') return this.paymentNumbers.airtel;
    if (method === 'mpesa') return this.paymentNumbers.mpesa;
    return '';
  }

  protected whatsappOrderLink(): string {
    const success = this.orderSuccess();
    const name = success?.name || this.orderForm.customerName || '';
    const product = success?.product || this.orderForm.product || '';
    const ref = success?.orderId ? success.orderId.slice(0, 8).toUpperCase() : '';
    const text = `Hello A.B Hair & Cosmetics, I placed an order on your website.${name ? ` Name: ${name}.` : ''}${product ? ` Order: ${product}.` : ''}${ref ? ` Reference: ${ref}.` : ''}`;
    return `https://wa.me/${this.whatsappNumber}?text=${encodeURIComponent(text)}`;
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

import { Component, OnInit, effect, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { DatePipe } from '@angular/common';
import { AuthService } from '../auth.service';

type OrderStatus = 'new' | 'contacted' | 'completed' | 'cancelled';

interface OrderItem {
  name: string;
  qty: number;
  price: string;
  image: string;
  category?: string;
  lineTotal?: number;
}

interface Order {
  id: string;
  createdAt: string;
  status: OrderStatus;
  customerName: string;
  phone: string;
  email: string;
  deliveryMethod: string;
  address: string;
  product: string;
  quantity: number;
  sizeLength?: string;
  color?: string;
  note: string;
}

interface OrderView extends Order {
  items: OrderItem[];
  payment: string;
  customerNote: string;
  total: number;
  paymentStatus?: 'pending' | 'success' | 'failed';
  paymentRef?: string;
}

interface OrderGroup {
  key: string;
  customerName: string;
  phone: string;
  email: string;
  orders: OrderView[];
  total: number;
  itemCount: number;
  latestAt: string;
}

interface Product {
  id: string;
  createdAt?: string;
  name: string;
  category: string;
  price: string;
  image: string;
  description?: string;
  note?: string;
}

@Component({
  selector: 'app-admin',
  imports: [FormsModule, DatePipe],
  templateUrl: './admin.html',
  styleUrl: './admin.css',
})
export class Admin implements OnInit {
  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly orders = signal<Order[]>([]);
  protected readonly products = signal<Product[]>([]);
  protected readonly orderFilter = signal<'all' | OrderStatus>('all');
  protected readonly activeTab = signal<'orders' | 'products'>('orders');

  protected readonly signingIn = signal(false);
  protected readonly signInError = signal('');
  protected readonly showPassword = signal(false);
  protected signInForm = { email: '', password: '' };

  protected readonly productSaving = signal(false);
  protected readonly productError = signal('');
  protected readonly productSuccess = signal('');
  protected readonly showProductForm = signal(false);
  protected productForm = {
    name: '',
    category: 'Hair',
    price: '',
    image: '',
    note: 'Available',
  };

  protected readonly showOrderForm = signal(false);
  protected readonly orderSaving = signal(false);
  protected readonly orderSaveError = signal('');
  protected readonly orderSaveSuccess = signal('');
  protected readonly expandedOrderId = signal<string | null>(null);
  protected orderForm = {
    customerName: '',
    phone: '',
    email: '',
    deliveryMethod: 'Pickup' as 'Pickup' | 'Delivery',
    address: '',
    product: '',
    quantity: 1,
    note: '',
    selectedProductId: '',
  };

  protected readonly selectedOrderIds = signal<Set<string>>(new Set());

  private didAutoLoad = false;

  constructor(private http: HttpClient, protected auth: AuthService) {
    effect(() => {
      const ready = this.auth.loaded();
      const isAdmin = this.auth.isAdmin();
      if (ready && isAdmin && !this.didAutoLoad) {
        this.didAutoLoad = true;
        this.refresh();
      }
      if (ready && !isAdmin) {
        this.didAutoLoad = false;
      }
    });
  }

  ngOnInit(): void {
    // Data auto-loads via auth state effect.
  }

  protected signIn(): void {
    this.signInError.set('');
    const email = this.signInForm.email.trim();
    const password = this.signInForm.password;
    if (!email || !password) { this.signInError.set('Enter your admin email and password.'); return; }
    this.signingIn.set(true);
    this.auth.signin({ email, password }).subscribe({
      next: () => {
        this.signingIn.set(false);
        this.signInForm.password = '';
        if (!this.auth.isAdmin()) {
          this.signInError.set('This account does not have admin access.');
          this.auth.signout();
          return;
        }
        this.refresh();
      },
      error: (err) => {
        this.signingIn.set(false);
        const detail = typeof err?.error === 'string' ? err.error.trim().slice(0, 120) : '';
        this.signInError.set(err?.error?.message || (err?.status ? `Sign-in failed (HTTP ${err.status}). ${detail}` : 'Could not sign in.'));
      },
    });
  }

  protected logout(): void {
    this.auth.signout();
    this.orders.set([]);
    this.products.set([]);
  }

  protected refresh(): void {
    this.loadOrders();
    this.loadProducts();
  }

  protected loadOrders(): void {
    this.loading.set(true);
    this.error.set('');
    this.http.get<{ orders: Order[] }>('/api/orders', { headers: this.auth.headers() }).subscribe({
      next: (res) => { this.orders.set(res.orders || []); this.loading.set(false); },
      error: (err) => { this.loading.set(false); this.error.set(err?.error?.message || 'Could not load orders.'); },
    });
  }

  protected loadProducts(): void {
    this.http.get<any>('/api/products').subscribe({
      next: (res) => { const products = Array.isArray(res) ? res : (res?.products ?? []); this.products.set(products); },
      error: () => { this.products.set([]); },
    });
  }

  private parsePrice(v: string): number {
    return Number(String(v || '').replace(/[^0-9.]/g, '')) || 0;
  }

  protected formatMoney(n: number): string {
    return `TSh ${n.toLocaleString('en-US')}`;
  }

  protected paymentStatusLabel(status?: string): string {
    if (status === 'success') return 'Paid';
    if (status === 'pending') return 'Awaiting payment';
    if (status === 'failed') return 'Payment failed';
    return '';
  }

  protected orderView(order: Order): OrderView {
    let items: OrderItem[] = [];
    let payment = '';
    let customerNote = '';
    let paymentStatus: OrderView['paymentStatus'];
    let paymentRef = '';
    try {
      const parsed = JSON.parse(order.note || '');
      const cart = parsed?.ab_cart;
      if (cart && Array.isArray(cart.items)) {
        items = cart.items.map((it: any) => ({
          name: String(it?.name || ''),
          qty: Math.max(1, Number(it?.qty) || 1),
          price: String(it?.price || ''),
          image: String(it?.image || ''),
          category: String(it?.category || ''),
          lineTotal: Number(it?.lineTotal) || (this.parsePrice(String(it?.price || '')) * Math.max(1, Number(it?.qty) || 1)),
        })).filter((it: OrderItem) => it.name);
        payment = String(cart.payment || '');
        customerNote = String(cart.customerNote || '');
      }
      const pay = parsed?.ab_payment;
      if (pay) {
        const s = String(pay.status || '');
        if (s === 'success' || s === 'pending' || s === 'failed') paymentStatus = s;
        paymentRef = String(pay.reference || pay.transactionId || '');
      }
    } catch {
      customerNote = order.note || '';
    }

    if (items.length === 0) {
      items = [{
        name: order.product,
        qty: Math.max(1, Number(order.quantity) || 1),
        price: '',
        image: '',
        lineTotal: 0,
      }];
    }

    const total = items.reduce((sum, it) => sum + (Number(it.lineTotal) || (this.parsePrice(it.price) * it.qty)), 0);
    return { ...order, items, payment, customerNote, total, paymentStatus, paymentRef };
  }

  protected filteredOrders(): OrderView[] {
    const f = this.orderFilter();
    const list = this.orders().map(o => this.orderView(o));
    return f === 'all' ? list : list.filter(o => o.status === f);
  }

  protected groupedOrders(): OrderGroup[] {
    const groups = new Map<string, OrderGroup>();
    for (const order of this.filteredOrders()) {
      const key = (order.phone || '').replace(/\s+/g, '').toLowerCase() || (order.email || '').toLowerCase() || order.customerName.toLowerCase();
      const existing = groups.get(key);
      if (existing) {
        existing.orders.push(order);
        existing.total += order.total;
        existing.itemCount += order.items.reduce((s, i) => s + i.qty, 0);
        if (order.createdAt > existing.latestAt) existing.latestAt = order.createdAt;
        if (!existing.email && order.email) existing.email = order.email;
      } else {
        groups.set(key, {
          key,
          customerName: order.customerName,
          phone: order.phone,
          email: order.email,
          orders: [order],
          total: order.total,
          itemCount: order.items.reduce((s, i) => s + i.qty, 0),
          latestAt: order.createdAt,
        });
      }
    }
    return Array.from(groups.values()).sort((a, b) => b.latestAt.localeCompare(a.latestAt));
  }

  protected groupStatus(group: OrderGroup): OrderStatus {
    if (group.orders.some(o => o.status === 'new')) return 'new';
    if (group.orders.some(o => o.status === 'contacted')) return 'contacted';
    if (group.orders.every(o => o.status === 'completed')) return 'completed';
    return group.orders[0]?.status || 'new';
  }

  protected toggleOrderDetails(id: string): void {
    this.expandedOrderId.set(this.expandedOrderId() === id ? null : id);
  }

  protected isExpanded(id: string): boolean {
    return this.expandedOrderId() === id;
  }

  protected count(status: OrderStatus): number {
    return this.orders().filter(o => o.status === status).length;
  }

  protected setStatus(order: Order, status: OrderStatus): void {
    this.http.patch<{ order: Order }>(`/api/orders/${order.id}`, { status }, { headers: this.auth.headers() }).subscribe({
      next: (res) => { this.orders.set(this.orders().map(o => o.id === order.id ? res.order : o)); },
      error: (err) => { this.error.set(err?.error?.message || 'Could not update order.'); },
    });
  }

  protected deleteOrder(order: Order): void {
    if (!confirm(`Delete order from ${order.customerName}?`)) return;
    this.http.delete(`/api/orders/${order.id}`, { headers: this.auth.headers() }).subscribe({
      next: () => { this.orders.set(this.orders().filter(o => o.id !== order.id)); },
      error: (err) => { this.error.set(err?.error?.message || 'Could not delete order.'); },
    });
  }

  protected onProductImageSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    this.productError.set('');
    this.productSuccess.set('');
    if (!file) { this.productForm.image = ''; return; }
    if (!file.type.startsWith('image/')) { this.productError.set('Please select an image file.'); input.value = ''; return; }
    if (file.size > 8 * 1024 * 1024) { this.productError.set('Image is too large. Use an image under 8MB.'); input.value = ''; return; }

    const reader = new FileReader();
    reader.onload = () => {
      const src = String(reader.result || '');
      const img = new Image();
      img.onload = () => {
        const max = 700;
        let { width, height } = img;
        if (width > max || height > max) {
          const scale = Math.min(max / width, max / height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) { this.productForm.image = src; return; }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        let dataUrl = canvas.toDataURL('image/jpeg', 0.72);
        if (dataUrl.length > 180000) dataUrl = canvas.toDataURL('image/jpeg', 0.62);
        if (dataUrl.length > 180000) dataUrl = canvas.toDataURL('image/jpeg', 0.52);
        if (dataUrl.length > 180000) dataUrl = canvas.toDataURL('image/jpeg', 0.42);
        this.productForm.image = dataUrl;
      };
      img.onerror = () => { this.productError.set('Could not read the selected image.'); };
      img.src = src;
    };
    reader.onerror = () => { this.productError.set('Could not read the selected image.'); };
    reader.readAsDataURL(file);
  }

  protected saveProduct(): void {
    this.productError.set('');
    this.productSuccess.set('');
    const name = this.productForm.name.trim();
    const price = this.productForm.price.trim();
    const category = this.productForm.category.trim() || 'Hair';
    if (!name || !price) { this.productError.set('Product name and price are required.'); return; }
    if (!this.productForm.image) { this.productError.set('Please upload a product image.'); return; }
    this.productSaving.set(true);
    this.http.post<{ product: Product }>('/api/products', {
      name,
      category,
      price: price.startsWith('TSh') ? price : `TSh ${price}`,
      image: this.productForm.image,
      description: name,
      note: this.productForm.note.trim() || 'Available',
    }, { headers: this.auth.headers() }).subscribe({
      next: (res) => {
        this.productSaving.set(false);
        this.productSuccess.set('Product added to collection.');
        this.products.set([res.product, ...this.products()]);
        this.productForm = { name: '', category: 'Hair', price: '', image: '', note: 'Available' };
        this.showProductForm.set(false);
      },
      error: (err) => {
        this.productSaving.set(false);
        this.productError.set(err?.error?.message || 'Could not add product.');
      },
    });
  }

  protected openProductForm(): void {
    this.productError.set('');
    this.productSuccess.set('');
    this.showProductForm.set(true);
  }

  protected toggleProductForm(): void {
    if (this.showProductForm()) {
      this.showProductForm.set(false);
    } else {
      this.openProductForm();
    }
  }

  protected deleteProduct(product: Product): void {
    if (!confirm(`Delete "${product.name}" from the collection?`)) return;
    this.http.delete(`/api/products/${product.id}`, { headers: this.auth.headers() }).subscribe({
      next: () => { this.products.set(this.products().filter(p => p.id !== product.id)); },
      error: (err) => { this.productError.set(err?.error?.message || 'Could not delete product.'); },
    });
  }

  protected statusLabel(status: OrderStatus): string {
    return ({ new: 'New', contacted: 'Contacted', completed: 'Completed', cancelled: 'Cancelled' } as const)[status];
  }

  protected waLink(order: Order): string {
    const text = `Hello ${order.customerName}, this is A.B Hair & Cosmetics regarding your order (${order.product}).`;
    return `https://wa.me/${String(order.phone || '').replace(/[^0-9]/g, '')}?text=${encodeURIComponent(text)}`;
  }

  protected toggleOrderForm(): void {
    this.showOrderForm.set(!this.showOrderForm());
    this.orderSaveError.set('');
    this.orderSaveSuccess.set('');
  }

  protected isSelected(orderId: string): boolean {
    return this.selectedOrderIds().has(orderId);
  }

  protected toggleSelected(orderId: string, checked: boolean): void {
    const next = new Set(this.selectedOrderIds());
    if (checked) next.add(orderId); else next.delete(orderId);
    this.selectedOrderIds.set(next);
  }

  protected selectedCount(): number {
    return this.selectedOrderIds().size;
  }

  protected clearSelection(): void {
    this.selectedOrderIds.set(new Set());
  }

  protected allVisibleSelected(): boolean {
    const visible = this.filteredOrders();
    return visible.length > 0 && visible.every(o => this.selectedOrderIds().has(o.id));
  }

  protected toggleSelectAllVisible(checked: boolean): void {
    const next = new Set(this.selectedOrderIds());
    for (const o of this.filteredOrders()) {
      if (checked) next.add(o.id); else next.delete(o.id);
    }
    this.selectedOrderIds.set(next);
  }

  protected deleteSelectedOrders(): void {
    const ids = Array.from(this.selectedOrderIds());
    if (ids.length === 0) return;
    if (!confirm(`Delete ${ids.length} selected order(s)?`)) return;
    let done = 0;
    let failed = 0;
    for (const id of ids) {
      this.http.delete(`/api/orders/${id}`, { headers: this.auth.headers() }).subscribe({
        next: () => {
          done++;
          this.orders.set(this.orders().filter(o => o.id !== id));
          const next = new Set(this.selectedOrderIds()); next.delete(id); this.selectedOrderIds.set(next);
          if (done + failed === ids.length && failed > 0) this.error.set(`Deleted ${done} order(s), but ${failed} failed.`);
        },
        error: () => {
          failed++;
          if (done + failed === ids.length) this.error.set(`Deleted ${done} order(s), but ${failed} failed.`);
        },
      });
    }
  }

  protected onOrderProductSelect(productId: string): void {
    this.orderForm.selectedProductId = productId;
    const p = this.products().find(x => x.id === productId);
    if (p) {
      this.orderForm.product = p.name;
      if (!this.orderForm.note) this.orderForm.note = '';
    }
  }

  protected createOrder(): void {
    this.orderSaveError.set('');
    this.orderSaveSuccess.set('');
    const customerName = this.orderForm.customerName.trim();
    const phone = this.orderForm.phone.trim();
    const product = this.orderForm.product.trim();
    const quantity = Math.max(1, Number(this.orderForm.quantity) || 1);
    if (!customerName || !phone || !product) {
      this.orderSaveError.set('Customer name, phone, and product are required.');
      return;
    }
    if (this.orderForm.deliveryMethod === 'Delivery' && !this.orderForm.address.trim()) {
      this.orderSaveError.set('Delivery address is required for delivery orders.');
      return;
    }

    const selected = this.products().find(x => x.id === this.orderForm.selectedProductId);
    let note = this.orderForm.note.trim();
    if (selected) {
      const meta = {
        ab_cart: {
          items: [{
            name: selected.name,
            qty: quantity,
            price: selected.price,
            image: selected.image,
            category: selected.category,
            lineTotal: this.parsePrice(selected.price) * quantity,
          }],
          subtotal: this.parsePrice(selected.price) * quantity,
          payment: 'Manual',
          customerNote: this.orderForm.note.trim(),
        },
      };
      note = JSON.stringify(meta);
    }

    this.orderSaving.set(true);
    this.http.post<{ order: Order }>('/api/orders', {
      customerName,
      phone,
      email: this.orderForm.email.trim(),
      deliveryMethod: this.orderForm.deliveryMethod,
      address: this.orderForm.address.trim(),
      product,
      quantity,
      note,
    }, { headers: this.auth.headers() }).subscribe({
      next: (res) => {
        this.orderSaving.set(false);
        this.orderSaveSuccess.set('Order added.');
        this.orders.set([res.order as Order, ...this.orders()]);
        this.orderForm = { customerName: '', phone: '', email: '', deliveryMethod: 'Pickup', address: '', product: '', quantity: 1, note: '', selectedProductId: '' };
        this.showOrderForm.set(false);
        this.loadOrders();
      },
      error: (err) => {
        this.orderSaving.set(false);
        this.orderSaveError.set(err?.error?.message || 'Could not add order.');
      },
    });
  }
}

import { Component, OnInit, OnDestroy, effect, signal, inject, PLATFORM_ID } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { DatePipe, isPlatformBrowser } from '@angular/common';
import { AuthService } from '../auth.service';
import { formatPhone, normalizePhoneDigits, telUrl, whatsAppChatUrl } from '../phone.util';

type OrderStatus = 'new' | 'contacted' | 'completed' | 'delivered' | 'cancelled';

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
  deletedAt?: string | null;
  deleted_at?: string | null;
}

interface OrderView extends Order {
  items: OrderItem[];
  payment: string;
  total: number;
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
  discountPrice?: string;
  image: string;
  description?: string;
  available?: boolean;
}

@Component({
  selector: 'app-admin',
  imports: [FormsModule, DatePipe],
  templateUrl: './admin.html',
  styleUrl: './admin.css',
})
export class Admin implements OnInit, OnDestroy {
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly orders = signal<Order[]>([]);
  protected readonly products = signal<Product[]>([]);
  protected readonly orderFilter = signal<'all' | OrderStatus>('all');
  protected readonly searchQuery = signal('');
  protected readonly activeTab = signal<'orders' | 'products'>('orders');
  protected readonly newOrderNotice = signal('');
  protected readonly actionNotice = signal('');
  protected readonly trashedOrders = signal<Order[]>([]);
  protected readonly trashOpen = signal(false);
  protected readonly trashBusy = signal(false);
  protected readonly alertsEnabled = signal(false);
  protected readonly alertsUnsupported = signal(false);
  protected readonly alertsBusy = signal(false);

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
    discountPrice: '',
    description: '',
    image: '',
  };

  protected readonly editingProductId = signal<string | null>(null);
  protected readonly editSaving = signal(false);
  protected editForm = {
    name: '',
    category: 'Hair',
    price: '',
    discountPrice: '',
    description: '',
    image: '',
    available: true,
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
    selectedProductId: '',
  };

  protected readonly selectedOrderIds = signal<Set<string>>(new Set());
  protected readonly bulkDeleting = signal(false);
  protected readonly selectionMode = signal(false);

  private didAutoLoad = false;
  private knownOrderIds = new Set<string>();
  private pollTimer: any = null;
  private readonly alertsPrefKey = 'ab_order_alerts_enabled';

  constructor(private http: HttpClient, protected auth: AuthService) {
    effect(() => {
      const ready = this.auth.loaded();
      const isAdmin = this.auth.isAdmin();
      if (ready && isAdmin && !this.didAutoLoad) {
        this.didAutoLoad = true;
        this.refresh();
        this.startPolling();
      }
      if (ready && !isAdmin) {
        this.didAutoLoad = false;
        this.stopPolling();
      }
    });
  }

  ngOnInit(): void {
    if (!this.isBrowser) return;
    if (!('Notification' in window)) {
      this.alertsUnsupported.set(true);
      return;
    }
    // Alerts are strictly opt-in: only restore push if the admin explicitly turned them on.
    let pref = '';
    try { pref = localStorage.getItem(this.alertsPrefKey) || ''; } catch {}
    if (pref === 'on' && Notification.permission === 'granted') {
      this.alertsEnabled.set(true);
      void this.subscribeToPush().catch(() => {});
    } else {
      this.alertsEnabled.set(false);
    }
  }

  ngOnDestroy(): void {
    this.stopPolling();
  }

  private startPolling(): void {
    if (!this.isBrowser) return;
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      if (this.auth.isAdmin() && !this.loading()) this.loadOrders(true);
    }, 20000);
  }

  private stopPolling(): void {
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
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
    this.trashedOrders.set([]);
    this.trashOpen.set(false);
  }

  protected refresh(): void {
    this.loadOrders();
    this.loadProducts();
    this.loadTrash();
  }

  protected loadOrders(silent = false): void {
    if (!silent) { this.loading.set(true); this.error.set(''); }
    this.http.get<{ orders: Order[] }>('/api/orders', { headers: this.auth.headers() }).subscribe({
      next: (res) => {
        const next = res.orders || [];
        this.detectNewOrders(next, silent);
        this.orders.set(next);
        this.loading.set(false);
      },
      error: (err) => {
        this.loading.set(false);
        if (!silent) this.error.set(err?.error?.message || 'Could not load orders.');
      },
    });
  }

  private detectNewOrders(next: Order[], silent: boolean): void {
    const ids = new Set(next.map((o) => String(o.id)));
    if (this.knownOrderIds.size === 0) {
      this.knownOrderIds = ids;
      return;
    }
    const fresh = next.filter((o) => !this.knownOrderIds.has(String(o.id)));
    this.knownOrderIds = ids;
    if (!silent || fresh.length === 0) return;
    const first = fresh[0];
    const msg = fresh.length === 1
      ? `New order: ${first.customerName || 'Customer'} (${first.product || 'Order'})`
      : `${fresh.length} new orders received`;
    this.newOrderNotice.set(msg);
    if (this.alertsEnabled()) {
      this.playNotificationSound();
      if (this.isBrowser && 'Notification' in window && Notification.permission === 'granted') {
        try { new Notification('A.B Hair & Cosmetics', { body: msg }); } catch {}
      }
    }
    setTimeout(() => {
      if (this.newOrderNotice() === msg) this.newOrderNotice.set('');
    }, 8000);
  }

  private requestNotificationPermission(): Promise<void> {
    if (!this.isBrowser || !('Notification' in window) || Notification.permission !== 'default') return Promise.resolve();
    try { return Promise.resolve(Notification.requestPermission()).then(() => undefined).catch(() => undefined); }
    catch { return Promise.resolve(); }
  }

  protected async toggleNotifications(): Promise<void> {
    if (!this.isBrowser || this.alertsBusy()) return;
    this.alertsBusy.set(true);
    try {
      if (this.alertsEnabled()) {
        await this.disableNotifications();
      } else {
        await this.enableNotifications();
      }
    } finally {
      this.alertsBusy.set(false);
    }
  }

  /** Manual opt-in: requested only when the admin clicks the alerts toggle. */
  protected async enableNotifications(): Promise<void> {
    if (!this.isBrowser) return;
    if (!('Notification' in window)) {
      this.alertsUnsupported.set(true);
      this.showAlertNotice('Notifications are not supported on this browser.');
      return;
    }
    try {
      if (Notification.permission === 'default') await this.requestNotificationPermission();
      if (Notification.permission !== 'granted') {
        this.alertsEnabled.set(false);
        try { localStorage.setItem(this.alertsPrefKey, 'off'); } catch {}
        this.showAlertNotice('Please allow notifications in your browser settings to receive order alerts.');
        return;
      }
      await this.subscribeToPush();
      this.alertsEnabled.set(true);
      try { localStorage.setItem(this.alertsPrefKey, 'on'); } catch {}
      this.showAlertNotice('Order alerts are on — you will be notified even when this page is closed.');
    } catch (e: any) {
      this.showAlertNotice(e?.message || 'Could not enable notifications.');
    }
  }

  /** Manual opt-out: removes the push subscription from this browser and the server. */
  protected async disableNotifications(): Promise<void> {
    if (!this.isBrowser) return;
    this.alertsEnabled.set(false);
    try { localStorage.setItem(this.alertsPrefKey, 'off'); } catch {}
    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.ready.catch(() => null);
        const sub = await reg?.pushManager?.getSubscription();
        if (sub) {
          const endpoint = sub.endpoint;
          const unsubscribed = await sub.unsubscribe();
          if (unsubscribed && endpoint && this.auth.token()) {
            await fetch('/api/admin/push-unsubscribe', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.auth.token()}` },
              body: JSON.stringify({ endpoint }),
            }).catch(() => {});
          }
        }
      }
      this.showAlertNotice('Order alerts are off.');
    } catch (e: any) {
      this.showAlertNotice(e?.message || 'Could not turn off order alerts.');
    }
  }

  private showAlertNotice(msg: string): void {
    this.newOrderNotice.set(msg);
    setTimeout(() => { if (this.newOrderNotice() === msg) this.newOrderNotice.set(''); }, 6000);
  }

  private async subscribeToPush(): Promise<void> {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
    const reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    const keyRes = await fetch('/api/push/public-key');
    const keyData = await keyRes.json().catch(() => ({} as any));
    if (!keyData?.configured || !keyData?.publicKey) return; // browser notifications still work
    const key = this.urlBase64ToUint8Array(String(keyData.publicKey));
    const existing = await reg.pushManager.getSubscription();
    // Resubscribe if the stored subscription was created with an older VAPID key.
    const existingKey = existing ? new Uint8Array(existing.options.applicationServerKey as ArrayBuffer) : null;
    const keyMatches = !!existingKey && existingKey.length === key.length && existingKey.every((v, i) => v === key[i]);
    if (existing && !keyMatches) {
      try { await existing.unsubscribe(); } catch {}
    }
    const sub = (keyMatches && existing) || await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: key as unknown as BufferSource,
    });
    const saveRes = await fetch('/api/admin/push-subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.auth.token()}` },
      body: JSON.stringify({ subscription: sub }),
    });
    if (!saveRes.ok) {
      const detail = await saveRes.json().catch(() => ({} as any));
      throw new Error(detail?.message || 'Could not register this device for background alerts.');
    }
  }

  private urlBase64ToUint8Array(base64String: string): Uint8Array {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const out = new ArrayBuffer(raw.length);
    const view = new Uint8Array(out);
    for (let i = 0; i < raw.length; i++) view[i] = raw.charCodeAt(i);
    return view;
  }

  private playNotificationSound(): void {
    if (!this.isBrowser) return;
    try {
      const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.value = 0.04;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.18);
      osc.onended = () => { try { ctx.close(); } catch {} };
    } catch {}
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

  protected formatPriceLabel(value: string): string {
    const n = this.parsePrice(value);
    return n ? this.formatMoney(n) : String(value || '-');
  }

  protected discountPercent(product: Product): number {
    const price = this.parsePrice(product.price);
    const discount = this.parsePrice(product.discountPrice || '');
    return price > 0 && discount > 0 && discount < price ? Math.round((1 - discount / price) * 100) : 0;
  }

  protected orderView(order: Order): OrderView {
    let items: OrderItem[] = [];
    let payment = '';
    try {
      const raw = String((order as any).note || '');
      const parsed = raw ? JSON.parse(raw) : null;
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
      }
    } catch {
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
    return { ...order, items, payment, total };
  }

  protected filteredOrders(): OrderView[] {
    const f = this.orderFilter();
    const q = this.searchQuery().trim().toLowerCase();
    const qDigits = q.replace(/\D/g, '');
    let list = this.orders().map(o => this.orderView(o));
    if (f !== 'all') list = list.filter(o => o.status === f);
    if (q) {
      list = list.filter((o) => {
        const haystacks = [o.id, o.customerName, o.phone, o.email, o.product, o.address, ...o.items.map((i) => i.name)];
        const matchesText = haystacks.some((v) => String(v || '').toLowerCase().includes(q));
        const phoneDigits = String(o.phone || '').replace(/\D/g, '');
        const matchesPhone = qDigits.length >= 3 && phoneDigits.includes(qDigits);
        return matchesText || matchesPhone;
      });
    }
    return list;
  }

  protected selectedCount(): number {
    return this.selectedOrderIds().size;
  }

  protected isSelected(id: string): boolean {
    return this.selectedOrderIds().has(id);
  }

  protected toggleSelect(id: string, event?: Event): void {
    event?.stopPropagation();
    const next = new Set(this.selectedOrderIds());
    if (next.has(id)) next.delete(id); else next.add(id);
    this.selectedOrderIds.set(next);
  }

  protected selectedInFilteredCount(): number {
    const selected = this.selectedOrderIds();
    return this.filteredOrders().reduce((n, o) => n + (selected.has(o.id) ? 1 : 0), 0);
  }

  protected allFilteredSelected(): boolean {
    const filtered = this.filteredOrders();
    return filtered.length > 0 && this.selectedInFilteredCount() === filtered.length;
  }

  protected someFilteredSelected(): boolean {
    const n = this.selectedInFilteredCount();
    return n > 0 && !this.allFilteredSelected();
  }

  protected toggleSelectFiltered(event?: Event): void {
    event?.stopPropagation();
    const filtered = this.filteredOrders();
    if (filtered.length === 0) return;
    const next = new Set(this.selectedOrderIds());
    if (this.allFilteredSelected()) {
      for (const o of filtered) next.delete(o.id);
    } else {
      for (const o of filtered) next.add(o.id);
    }
    this.selectedOrderIds.set(next);
  }

  protected enterSelectionMode(): void {
    if (this.selectionMode()) {
      this.openTrash();
      return;
    }
    this.activeTab.set('orders');
    this.selectedOrderIds.set(new Set());
    this.selectionMode.set(true);
    this.actionNotice.set('');
  }

  protected clearSelection(): void {
    this.selectedOrderIds.set(new Set());
    this.selectionMode.set(false);
  }

  protected cancelSelectionMode(): void {
    this.clearSelection();
  }

  protected deleteSelectedOrders(): void {
    const ids = this.filteredOrders().filter(o => this.selectedOrderIds().has(o.id)).map(o => o.id);
    if (ids.length === 0) return;
    const count = ids.length;
    if (!confirm(`Move ${count} selected order${count === 1 ? '' : 's'} to Trash? You can restore them later.`)) return;
    this.bulkDeleting.set(true);
    this.error.set('');
    const okIds = new Set<string>();
    let failed = 0;
    let done = 0;
    const finish = () => {
      done++;
      if (done < ids.length) return;
      if (okIds.size > 0) {
        this.orders.set(this.orders().filter(o => !okIds.has(o.id)));
        if (this.expandedOrderId() && okIds.has(this.expandedOrderId()!)) this.expandedOrderId.set(null);
        const nextSel = new Set(this.selectedOrderIds());
        for (const id of okIds) nextSel.delete(id);
        this.selectedOrderIds.set(nextSel);
        this.loadTrash();
      }
      this.bulkDeleting.set(false);
      if (failed > 0) {
        this.error.set(`${okIds.size} moved to Trash, but ${failed} could not be moved. Please try again.`);
      } else {
        this.actionNotice.set(`${okIds.size} order${okIds.size === 1 ? '' : 's'} moved to Trash.`);
        this.cancelSelectionMode();
      }
    };
    for (const id of ids) {
      this.http.delete<{ ok: boolean }>(`/api/orders/${id}`, { headers: this.auth.headers() }).subscribe({
        next: () => { okIds.add(id); finish(); },
        error: () => { failed++; finish(); },
      });
    }
  }

  protected totalSales(): number {
    return this.orders()
      .filter((o) => o.status !== 'cancelled')
      .reduce((sum, o) => sum + this.orderView(o).total, 0);
  }

  protected completedSales(): number {
    return this.orders()
      .filter((o) => o.status === 'completed' || o.status === 'delivered')
      .reduce((sum, o) => sum + this.orderView(o).total, 0);
  }

  protected todaySales(): number {
    const today = new Date();
    const y = today.getFullYear();
    const m = today.getMonth();
    const d = today.getDate();
    return this.orders()
      .filter((o) => (o.status === 'completed' || o.status === 'delivered'))
      .filter((o) => {
        const t = new Date(o.createdAt);
        return t.getFullYear() === y && t.getMonth() === m && t.getDate() === d;
      })
      .reduce((sum, o) => sum + this.orderView(o).total, 0);
  }

  protected todayOrdersCount(): number {
    const today = new Date();
    const y = today.getFullYear();
    const m = today.getMonth();
    const d = today.getDate();
    return this.orders().filter((o) => {
      const t = new Date(o.createdAt);
      return t.getFullYear() === y && t.getMonth() === m && t.getDate() === d;
    }).length;
  }

  protected completedOrdersCount(): number {
    return this.orders().filter((o) => o.status === 'completed' || o.status === 'delivered').length;
  }

  protected pendingOrdersCount(): number {
    return this.orders().filter((o) => o.status === 'new' || o.status === 'contacted').length;
  }

  protected cancelledOrdersCount(): number {
    return this.orders().filter((o) => o.status === 'cancelled').length;
  }

  protected last7DaysSales(): { key: string; label: string; total: number; count: number }[] {
    const days: { key: string; label: string; total: number; count: number }[] = [];
    const now = new Date();
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      const label = d.toLocaleDateString('en-GB', { weekday: 'short' });
      days.push({ key, label, total: 0, count: 0 });
    }
    const byKey = new Map(days.map((d) => [d.key, d]));
    for (const order of this.orders()) {
      if (order.status === 'cancelled') continue;
      const t = new Date(order.createdAt);
      if (Number.isNaN(t.getTime())) continue;
      const key = `${t.getFullYear()}-${t.getMonth()}-${t.getDate()}`;
      const bucket = byKey.get(key);
      if (!bucket) continue;
      bucket.total += this.orderView(order).total;
      bucket.count += 1;
    }
    return days;
  }

  protected maxDaySales(): number {
    return Math.max(1, ...this.last7DaysSales().map((d) => d.total));
  }

  protected statusChart(): { status: OrderStatus; label: string; count: number; color: string }[] {
    return [
      { status: 'new', label: 'New', count: this.count('new'), color: '#e23c78' },
      { status: 'contacted', label: 'Contacted', count: this.count('contacted'), color: '#f59e0b' },
      { status: 'completed', label: 'Completed', count: this.count('completed'), color: '#10b981' },
      { status: 'delivered', label: 'Delivered', count: this.count('delivered'), color: '#3b82f6' },
      { status: 'cancelled', label: 'Cancelled', count: this.count('cancelled'), color: '#9ca3af' },
    ];
  }

  protected maxStatusCount(): number {
    return Math.max(1, ...this.statusChart().map((s) => s.count));
  }

  protected chartBarHeight(total: number): number {
    const max = this.maxDaySales();
    return Math.max(6, Math.round((total / max) * 140));
  }

  protected statusBarWidth(count: number): number {
    const max = this.maxStatusCount();
    return Math.max(count > 0 ? 6 : 0, Math.round((count / max) * 100));
  }

  protected recentOrders(): OrderView[] {
    return this.orders()
      .map((o) => this.orderView(o))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 6);
  }

  protected goToOrders(filter: 'all' | OrderStatus = 'all'): void {
    this.orderFilter.set(filter);
    this.activeTab.set('orders');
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

  protected openOrderDetails(id: string): void {
    this.expandedOrderId.set(id);
  }

  protected toggleOrderDetails(id: string): void {
    this.expandedOrderId.set(this.expandedOrderId() === id ? null : id);
  }

  protected openOrder(id: string): void {
    this.goToOrders('all');
    this.expandedOrderId.set(id);
  }

  protected isExpanded(id: string): boolean {
    return this.expandedOrderId() === id;
  }

  protected selectedOrder(): OrderView | null {
    const id = this.expandedOrderId();
    if (!id) return null;
    const order = this.orders().find((o) => o.id === id);
    return order ? this.orderView(order) : null;
  }

  protected closeOrderModal(): void {
    this.expandedOrderId.set(null);
  }

  protected count(status: OrderStatus): number {
    return this.orders().filter(o => o.status === status).length;
  }

  protected completedRevenue(): number {
    return this.orders()
      .filter(o => o.status === 'completed')
      .reduce((sum, o) => sum + this.orderView(o).total, 0);
  }

  protected setStatus(order: Order, status: OrderStatus): void {
    this.http.patch<{ order: Order }>(`/api/orders/${order.id}`, { status }, { headers: this.auth.headers() }).subscribe({
      next: (res) => { this.orders.set(this.orders().map(o => o.id === order.id ? res.order : o)); },
      error: (err) => { this.error.set(err?.error?.message || 'Could not update order.'); },
    });
  }

  protected deleteOrder(order: Order): void {
    if (!confirm(`Move order from ${order.customerName} to Trash? You can restore it later.`)) return;
    this.http.delete<{ ok: boolean; trashed?: boolean }>(`/api/orders/${order.id}`, { headers: this.auth.headers() }).subscribe({
      next: () => {
        this.orders.set(this.orders().filter(o => o.id !== order.id));
        if (this.expandedOrderId() === order.id) this.expandedOrderId.set(null);
        this.actionNotice.set('Order moved to Trash. You can recover it from Trash.');
        this.loadTrash();
      },
      error: (err) => { this.error.set(err?.error?.message || 'Could not move order to trash.'); },
    });
  }

  protected loadTrash(): void {
    this.http.get<{ orders: Order[] }>('/api/orders/trash', { headers: this.auth.headers() }).subscribe({
      next: (res) => this.trashedOrders.set(res.orders || []),
      error: () => {},
    });
  }

  protected openTrash(): void {
    this.trashOpen.set(true);
    this.trashBusy.set(true);
    this.http.get<{ orders: Order[] }>('/api/orders/trash', { headers: this.auth.headers() }).subscribe({
      next: (res) => { this.trashedOrders.set(res.orders || []); this.trashBusy.set(false); },
      error: () => { this.trashBusy.set(false); this.error.set('Could not load trash.'); },
    });
  }

  protected closeTrash(): void {
    this.trashOpen.set(false);
  }

  protected restoreTrashedOrder(order: Order): void {
    this.trashBusy.set(true);
    this.http.post<{ ok: boolean; order: Order }>(`/api/orders/${order.id}/restore`, {}, { headers: this.auth.headers() }).subscribe({
      next: (res) => {
        this.trashBusy.set(false);
        this.trashedOrders.set(this.trashedOrders().filter(o => o.id !== order.id));
        this.orders.set([res.order, ...this.orders().filter(o => o.id !== order.id)]);
        this.actionNotice.set(`Order from ${res.order.customerName} restored.`);
      },
      error: (err) => { this.trashBusy.set(false); this.error.set(err?.error?.message || 'Could not restore order.'); },
    });
  }

  protected deleteTrashedOrderPermanently(order: Order): void {
    if (!confirm(`Permanently delete order from ${order.customerName}? This cannot be undone.`)) return;
    this.trashBusy.set(true);
    this.http.delete(`/api/orders/trash/${order.id}`, { headers: this.auth.headers() }).subscribe({
      next: () => {
        this.trashBusy.set(false);
        this.trashedOrders.set(this.trashedOrders().filter(o => o.id !== order.id));
        this.actionNotice.set('Order permanently deleted.');
      },
      error: (err) => { this.trashBusy.set(false); this.error.set(err?.error?.message || 'Could not delete order permanently.'); },
    });
  }

  protected emptyTrash(): void {
    if (!confirm('Permanently delete ALL orders in Trash? This cannot be undone.')) return;
    this.trashBusy.set(true);
    this.http.post<{ ok: boolean; deleted: number }>('/api/orders/trash/empty', {}, { headers: this.auth.headers() }).subscribe({
      next: (res) => {
        this.trashBusy.set(false);
        this.trashedOrders.set([]);
        this.actionNotice.set(`${res.deleted} order${res.deleted === 1 ? '' : 's'} permanently deleted.`);
      },
      error: (err) => { this.trashBusy.set(false); this.error.set(err?.error?.message || 'Could not empty trash.'); },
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
    const discountPrice = this.productForm.discountPrice.trim();
    const description = this.productForm.description.trim();
    const category = this.productForm.category.trim() || 'Hair';
    if (!name || !price) { this.productError.set('Product name and price are required.'); return; }
    if (!this.productForm.image) { this.productError.set('Please upload a product image.'); return; }
    this.productSaving.set(true);
    this.http.post<{ product: Product }>('/api/products', {
      name,
      category,
      price: price.startsWith('TSh') ? price : `TSh ${price}`,
      discountPrice: discountPrice ? (discountPrice.startsWith('TSh') ? discountPrice : `TSh ${discountPrice}`) : '',
      image: this.productForm.image,
      description: description || name,
      available: true,
    }, { headers: this.auth.headers() }).subscribe({
      next: (res) => {
        this.productSaving.set(false);
        this.productSuccess.set('Product added to collection.');
        this.products.set([res.product, ...this.products()]);
        this.productForm = { name: '', category: 'Hair', price: '', discountPrice: '', description: '', image: '' };
        this.showProductForm.set(false);
      },
      error: (err) => {
        this.productSaving.set(false);
        this.productError.set(err?.error?.message || 'Could not add product.');
      },
    });
  }

  protected toggleEditProduct(product: Product): void {
    if (this.editingProductId() === product.id) {
      this.closeEditProduct();
      return;
    }
    this.productError.set('');
    this.productSuccess.set('');
    this.editingProductId.set(product.id);
    this.editForm = {
      name: product.name || '',
      category: product.category || 'Hair',
      price: String(product.price || '').replace(/^TSh\s*/i, '').trim(),
      discountPrice: String(product.discountPrice || '').replace(/^TSh\s*/i, '').trim(),
      description: product.description || '',
      image: '',
      available: product.available !== false,
    };
  }

  protected closeEditProduct(): void {
    this.editingProductId.set(null);
    this.editForm = { name: '', category: 'Hair', price: '', discountPrice: '', description: '', image: '', available: true };
  }

  protected isEditing(productId: string): boolean {
    return this.editingProductId() === productId;
  }

  protected editingProduct(): Product | null {
    const id = this.editingProductId();
    return id ? (this.products().find(p => p.id === id) || null) : null;
  }

  protected onEditImageSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    this.productError.set('');
    if (!file) { this.editForm.image = ''; return; }
    if (!file.type.startsWith('image/')) { this.productError.set('Please select an image file.'); input.value = ''; return; }
    if (file.size > 8 * 1024 * 1024) { this.productError.set('Image is too large. Use an image under 8MB.'); input.value = ''; return; }
    const reader = new FileReader();
    reader.onload = () => {
      const src = String(reader.result || '');
      const img = new Image();
      img.onload = () => {
        const max = 700;
        let { width, height } = img;
        if (width > max || height > max) { const scale = Math.min(max / width, max / height); width = Math.round(width * scale); height = Math.round(height * scale); }
        const canvas = document.createElement('canvas');
        canvas.width = width; canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) { this.editForm.image = src; return; }
        ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, width, height); ctx.drawImage(img, 0, 0, width, height);
        let dataUrl = canvas.toDataURL('image/jpeg', 0.72);
        if (dataUrl.length > 180000) dataUrl = canvas.toDataURL('image/jpeg', 0.62);
        if (dataUrl.length > 180000) dataUrl = canvas.toDataURL('image/jpeg', 0.52);
        if (dataUrl.length > 180000) dataUrl = canvas.toDataURL('image/jpeg', 0.42);
        this.editForm.image = dataUrl;
      };
      img.onerror = () => { this.productError.set('Could not read the selected image.'); };
      img.src = src;
    };
    reader.onerror = () => { this.productError.set('Could not read the selected image.'); };
    reader.readAsDataURL(file);
  }

  protected saveEditedProduct(product: Product): void {
    this.productError.set('');
    this.productSuccess.set('');
    const name = this.editForm.name.trim();
    const price = this.editForm.price.trim();
    const discountPrice = this.editForm.discountPrice.trim();
    const description = this.editForm.description.trim();
    const category = this.editForm.category.trim() || 'Hair';
    if (!name || !price) { this.productError.set('Product name and price are required.'); return; }
    const patch: Record<string, unknown> = {
      name,
      category,
      price: price.startsWith('TSh') ? price : `TSh ${price}`,
      discountPrice: discountPrice ? (discountPrice.startsWith('TSh') ? discountPrice : `TSh ${discountPrice}`) : '',
      description: description || name,
      available: this.editForm.available !== false,
    };
    if (this.editForm.image) patch['image'] = this.editForm.image;
    this.editSaving.set(true);
    this.http.patch<{ product: Product }>(`/api/products/${product.id}`, patch, { headers: this.auth.headers() }).subscribe({
      next: (res) => {
        this.editSaving.set(false);
        this.products.set(this.products().map((p) => p.id === product.id ? res.product : p));
        this.productSuccess.set(`${res.product.name} updated.`);
        this.closeEditProduct();
      },
      error: (err) => {
        this.editSaving.set(false);
        this.productError.set(err?.error?.message || 'Could not update product.');
      },
    });
  }

  protected toggleAvailability(product: Product): void {
    const next = product.available === false;
    this.http.patch<{ product: Product }>(`/api/products/${product.id}`, { available: next }, { headers: this.auth.headers() }).subscribe({
      next: (res) => { this.products.set(this.products().map((p) => p.id === product.id ? res.product : p)); },
      error: (err) => { this.productError.set(err?.error?.message || 'Could not update product.'); },
    });
  }

  protected setDiscount(product: Product, value: string): void {
    const discountPrice = value.trim();
    this.http.patch<{ product: Product }>(`/api/products/${product.id}`, { discountPrice: discountPrice ? (discountPrice.startsWith('TSh') ? discountPrice : `TSh ${discountPrice}`) : '' }, { headers: this.auth.headers() }).subscribe({
      next: (res) => { this.products.set(this.products().map((p) => p.id === product.id ? res.product : p)); this.productSuccess.set(discountPrice ? `Discount set for ${product.name}.` : `Discount removed for ${product.name}.`); },
      error: (err) => { this.productError.set(err?.error?.message || 'Could not update discount.'); },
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
    return ({ new: 'New', contacted: 'Contacted', completed: 'Completed', delivered: 'Delivered', cancelled: 'Cancelled' } as const)[status];
  }

  protected waLink(order: Order): string {
    // E.164 digits with country code — direct WhatsApp chat, no "@" or local "07..." number.
    return whatsAppChatUrl(order.phone, '255748201020', this.orderWhatsAppMessage(this.orderView(order)));
  }

  protected orderWhatsAppMessage(order: OrderView): string {
    const ref = `AB-${order.id.slice(0, 8).toUpperCase()}`;
    const total = order.total ? this.formatMoney(order.total) : '';
    const items = order.items.map((it) => `${it.qty}x ${it.name}`).join(', ');
    if (order.status === 'completed' || order.status === 'delivered') {
      return [
        `Habari ${order.customerName || 'mteja'},`,
        `Oda yako ${ref} imekamilika na iko tayari.`,
        items ? `Bidhaa: ${items}.` : '',
        total ? `Jumla: ${total}.` : '',
        'Asante kwa kununua A.B Hair & Cosmetics.',
      ].filter(Boolean).join(' ');
    }
    return [
      `Habari ${order.customerName || 'mteja'},`,
      `Hii ni A.B Hair & Cosmetics kuhusu oda yako ${ref}.`,
      items ? `Bidhaa: ${items}.` : '',
      total ? `Jumla: ${total}.` : '',
      'Tafadhali tuthibitishe maelezo ya oda yako.',
    ].filter(Boolean).join(' ');
  }

  protected callLink(order: Order): string {
    return telUrl(order.phone);
  }

  protected toggleOrderForm(): void {
    this.showOrderForm.set(!this.showOrderForm());
    this.orderSaveError.set('');
    this.orderSaveSuccess.set('');
  }


  protected onOrderProductSelect(productId: string): void {
    this.orderForm.selectedProductId = productId;
    const p = this.products().find(x => x.id === productId);
    if (p) {
      this.orderForm.product = p.name;
    }
  }

  protected createOrder(): void {
    this.orderSaveError.set('');
    this.orderSaveSuccess.set('');
    const customerName = this.orderForm.customerName.trim();
    const phone = this.orderForm.phone.trim();
    const email = this.orderForm.email.trim();
    const product = this.orderForm.product.trim();
    const quantity = Math.max(1, Number(this.orderForm.quantity) || 1);
    if (!customerName || !phone || !email || !product) {
      this.orderSaveError.set('Customer name, WhatsApp number, email, and product are required.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      this.orderSaveError.set('Please enter a valid email address for the customer receipt.');
      return;
    }
    const normalizedPhone = formatPhone(phone);
    if (!normalizePhoneDigits(phone)) {
      this.orderSaveError.set('Please enter a valid WhatsApp number with country code (e.g. 0712 345 678 or +255 712 345 678).');
      return;
    }
    if (this.orderForm.deliveryMethod === 'Delivery' && !this.orderForm.address.trim()) {
      this.orderSaveError.set('Delivery address is required for delivery orders.');
      return;
    }

    const selected = this.products().find(x => x.id === this.orderForm.selectedProductId);
    let note = '';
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
        },
      };
      note = JSON.stringify(meta);
    }

    this.orderSaving.set(true);
    this.http.post<{ order: Order }>('/api/orders', {
      customerName,
      phone: normalizedPhone,
      email,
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
        this.orderForm = { customerName: '', phone: '', email: '', deliveryMethod: 'Pickup', address: '', product: '', quantity: 1, selectedProductId: '' };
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

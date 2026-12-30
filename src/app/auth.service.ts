import { Injectable, signal, computed } from '@angular/core';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { tap } from 'rxjs';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  phone: string;
  role: 'admin' | 'customer';
  createdAt: string;
}

interface AuthResponse {
  token: string;
  user: AuthUser;
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  readonly user = signal<AuthUser | null>(null);
  readonly token = signal<string>('');
  readonly loaded = signal(false);
  readonly isAdmin = computed(() => this.user()?.role === 'admin');
  readonly isLoggedIn = computed(() => !!this.user());

  constructor(private http: HttpClient) {
    this.restore();
    this.watchBrowserClose();
  }

  private restore(): void {
    if (typeof window === 'undefined') {
      this.loaded.set(true);
      return;
    }
    // Old persistent tokens must not survive the browser restart.
    window.localStorage.removeItem('ab_token');
    const token = window.sessionStorage.getItem('ab_token') || '';
    if (!token) {
      this.loaded.set(true);
      return;
    }
    this.token.set(token);
    this.http.get<{ user: AuthUser }>('/api/auth/me', { headers: this.headers() }).subscribe({
      next: (res) => {
        this.user.set(res.user);
        this.loaded.set(true);
      },
      error: () => {
        this.clearLocal();
        this.loaded.set(true);
      },
    });
  }

  signup(payload: { name: string; email: string; phone: string; password: string }) {
    return this.http.post<AuthResponse>('/api/auth/signup', payload).pipe(
      tap((res) => this.setSession(res.token, res.user))
    );
  }

  signin(payload: { email: string; password: string }) {
    return this.http.post<AuthResponse>('/api/auth/signin', payload).pipe(
      tap((res) => this.setSession(res.token, res.user))
    );
  }

  signout(): void {
    const token = this.token();
    if (token) {
      this.http.post('/api/auth/signout', {}, { headers: this.headers() }).subscribe({ next: () => {}, error: () => {} });
    }
    this.clearLocal();
  }

  headers(): HttpHeaders {
    return new HttpHeaders({ Authorization: `Bearer ${this.token()}` });
  }

  private watchBrowserClose(): void {
    if (typeof window === 'undefined') return;
    window.addEventListener('pagehide', () => {
      const token = this.token();
      if (!token) return;
      // Best-effort: tell the server to drop the session as the browser closes.
      void fetch('/api/auth/signout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: '{}',
        keepalive: true,
      }).catch(() => {});
    });
  }

  private setSession(token: string, user: AuthUser): void {
    this.token.set(token);
    this.user.set(user);
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem('ab_token', token);
      window.localStorage.removeItem('ab_token');
    }
  }

  private clearLocal(): void {
    this.token.set('');
    this.user.set(null);
    if (typeof window !== 'undefined') {
      window.sessionStorage.removeItem('ab_token');
      window.localStorage.removeItem('ab_token');
    }
  }
}

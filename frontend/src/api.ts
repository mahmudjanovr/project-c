export type UserRole =
  | 'SYSTEM_ADMIN'
  | 'TOP_MANAGER'
  | 'MANAGER'
  | 'BRANCH_ADMIN'
  | 'TEACHER';

export interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  role: UserRole;
  branchId: string | null;
  branchName: string | null;
}

export interface BranchItem {
  id: string;
  name: string;
  isActive: boolean;
  createdAt: string;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });

  const payload = (await response.json().catch(() => ({}))) as {
    error?: string;
    message?: string;
  };

  if (!response.ok) {
    throw new ApiError(
      response.status,
      payload.error ?? 'UNKNOWN_ERROR',
      payload.message ?? 'So‘rovni bajarishda xatolik yuz berdi.',
    );
  }

  return payload as T;
}

export const api = {
  getMe: () => request<{ user: AuthUser }>('/api/auth/me'),
  login: (email: string, password: string) =>
    request<{ user: AuthUser }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  logout: () =>
    request<{ ok: boolean }>('/api/auth/logout', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  listBranches: () => request<{ items: BranchItem[] }>('/api/branches'),
};

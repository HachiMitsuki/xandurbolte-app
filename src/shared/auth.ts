export interface PublicUser {
  id: string;
  email: string;
}

export interface AuthResponse {
  user: PublicUser;
}

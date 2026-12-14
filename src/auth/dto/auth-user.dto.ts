export type AuthUserDto = {
  login: string;
  password: string;
  newPassword?: string;
  passwordChangeUserId?: string;
  passwordChangeVersion?: number;
};

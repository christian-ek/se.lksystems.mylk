import { SimpleClass, env } from "homey";
import type Homey from "homey/lib/Homey";
import axios from "axios";
import type {
  AxiosInstance,
  AxiosRequestConfig,
  AxiosError,
  InternalAxiosRequestConfig,
  RawAxiosRequestHeaders,
  AxiosResponse,
  Method,
} from "axios";
import type {
  LoginRequest,
  LoginResponse,
  RefreshRequest,
  UserInfo,
  RealEstate,
  ArcHubConfig,
  ArcHubMeasurement,
  ArcSenseConfig,
  ArcSenseMeasurement,
  CubicSecureConfig,
  CubicSecureMeasurement,
  CubicDetectorConfig,
  CubicDetectorMeasurement,
  DeviceTitle,
  DeviceInformation,
  RealEstateStructure,
  DeviceMeasurement,
  HubStructure,
  SenseTemperatureDTO,
  Notification,
} from "./lk-types";
import { ValveState } from "./lk-types";

/** The API refused the supplied credentials. */
export class LkAuthRejectedError extends Error {}

export const HttpMethod: Record<string, Method> = {
  GET: "GET",
  POST: "POST",
  PUT: "PUT",
  DELETE: "DELETE",
  PATCH: "PATCH",
};

type RetriableRequestConfig = InternalAxiosRequestConfig & {
  _lkRetried?: boolean;
};

/** Backoff after the API rejects or throttles authentication. */
const AUTH_BACKOFF_INITIAL_MS = 15 * 60 * 1000;
const AUTH_BACKOFF_MAX_MS = 2 * 60 * 60 * 1000;
/** Cooldown after a transient failure (5xx, network) during authentication. */
const AUTH_TRANSIENT_COOLDOWN_MS = 60 * 1000;

export class LkApi extends SimpleClass {
  private static readonly instances = new Map<string, LkApi>();

  /**
   * Returns the shared client for an account. All devices using the same
   * account share one instance so that token refresh and login happen once,
   * instead of once per device.
   *
   * Devices may carry different passwords for the same account (e.g. after a
   * password change only some were updated); all of them are remembered and
   * tried on login, and the one that works becomes the current password.
   */
  static forAccount(email: string, password: string, homey: Homey): LkApi {
    const key = LkApi.accountKey(email);
    let api = LkApi.instances.get(key);
    if (!api) {
      api = new LkApi(email, password, homey);
      LkApi.instances.set(key, api);
    }
    api.knownPasswords.add(password);
    return api;
  }

  /**
   * Logs in with credentials entered by the user (pairing). Ignores any active
   * backoff, and on success makes the password the account's current one.
   * Returns the shared client for the account.
   */
  static async verifyCredentials(
    email: string,
    password: string,
    homey: Homey
  ): Promise<LkApi> {
    const key = LkApi.accountKey(email);
    const api = LkApi.instances.get(key) ?? new LkApi(email, password, homey);
    LkApi.instances.set(key, api);
    await api.verifyPassword(password);
    return api;
  }

  private static accountKey(email: string): string {
    return email.trim().toLowerCase();
  }

  private readonly SUBSCRIPTION_KEY: string;
  private readonly apiHost: string;
  private readonly client: AxiosInstance;
  private email: string;
  private password: string;
  private readonly knownPasswords = new Set<string>();
  private accessToken: string | null | undefined;
  private refreshToken: string | null | undefined;
  private homey: Homey;
  private authPromise: Promise<string> | null = null;
  private authBlockedUntil = 0;
  private authBackoffMs = AUTH_BACKOFF_INITIAL_MS;
  public debug = false;

  private constructor(
    email: string,
    password: string,
    homey: Homey,
    apiHost = "https://link2.lk.nu/"
  ) {
    super();

    this.homey = homey;
    this.email = email;
    this.password = password;
    this.knownPasswords.add(password);
    this.apiHost = apiHost;
    this.SUBSCRIPTION_KEY = env.LK_SUBSCRIPTION_KEY;

    if (!this.SUBSCRIPTION_KEY) {
      this.error("LK_SUBSCRIPTION_KEY is missing from env.json.");
      throw new Error("LK API subscription key is not configured.");
    }

    if (!email || !password) {
      this.error("Email and/or password not provided to LkApi constructor.");
      throw new Error("LkApi requires valid email and password.");
    }

    this.loadTokens();

    this.client = axios.create({
      headers: {
        "Content-Type": "application/json",
        "Api-Version": "1.0",
        "Ocp-Apim-Subscription-Key": this.SUBSCRIPTION_KEY,
      },
    });
    this.setupAxiosInterceptor();

    this.log("Initialized for host:", apiHost);
  }

  // biome-ignore lint/suspicious/noExplicitAny: logs
  log(...args: any[]): void {
    // Format date for console log
    const date = new Date();
    const formattedDate = `${date.toISOString().split("T")[0]} ${
      date.toTimeString().split(" ")[0]
    }`;

    console.log(formattedDate, "[log]", "[LkApi]", ...args);
  }

  // biome-ignore lint/suspicious/noExplicitAny: logs
  error(...args: any[]): void {
    // Format date for console log
    const date = new Date();
    const formattedDate = `${date.toISOString().split("T")[0]} ${
      date.toTimeString().split(" ")[0]
    }`;

    console.error(formattedDate, "[error]", "[LkApi]", ...args);
  }

  private loadTokens(): void {
    const storedAccessToken = this.homey.settings.get("lkAccessToken");
    const storedRefreshToken = this.homey.settings.get("lkRefreshToken");

    if (typeof storedAccessToken === "string" && storedAccessToken) {
      this.accessToken = storedAccessToken;
      this.log("Loaded access token from settings.");
    } else {
      this.accessToken = null;
      this.log("No valid access token found in settings.");
    }

    if (typeof storedRefreshToken === "string" && storedRefreshToken) {
      this.refreshToken = storedRefreshToken;
      this.log("Loaded refresh token from settings.");
    } else {
      this.refreshToken = null;
      this.log("No valid refresh token found in settings.");
    }
  }

  private saveTokens(access: string | null, refresh: string | null): void {
    this.homey.settings.set("lkAccessToken", access);
    this.homey.settings.set("lkRefreshToken", refresh);
    this.accessToken = access;
    this.refreshToken = refresh;

    if (access) {
      this.log("Saved new access token.");
    } else {
      this.log("Cleared access token.");
    }

    if (refresh) {
      this.log("Saved new refresh token.");
    } else {
      this.log("Cleared refresh token.");
    }
  }

  private setupAxiosInterceptor(): void {
    this.client.interceptors.response.use(
      (response) => response,
      async (error: AxiosError) => {
        const originalRequest = error.config as
          | RetriableRequestConfig
          | undefined;

        if (
          !originalRequest ||
          error.response?.status !== 401 ||
          originalRequest._lkRetried
        ) {
          return Promise.reject(error);
        }
        originalRequest._lkRetried = true;

        this.log(
          `Intercepted 401 for ${originalRequest.method?.toUpperCase()} ${
            originalRequest.url
          }. Re-authenticating.`
        );

        const usedToken = String(
          originalRequest.headers?.Authorization ?? ""
        ).replace(/^Bearer /, "");

        let newAccessToken: string;
        try {
          // Another request may already have renewed the token while this one
          // was in flight; only re-authenticate if we still hold the same token.
          newAccessToken =
            this.accessToken && this.accessToken !== usedToken
              ? this.accessToken
              : await this.authenticate(true);
        } catch (authError) {
          this.error(
            `Failed to re-authenticate after 401: ${this.describeError(
              authError
            )}`
          );
          return Promise.reject(error);
        }

        originalRequest.headers.Authorization = `Bearer ${newAccessToken}`;
        return this.client(originalRequest);
      }
    );
  }

  /**
   * Obtains a valid access token. Concurrent callers share a single in-flight
   * refresh/login so the API only sees one authentication attempt at a time.
   * With `invalidateCurrent`, the current access token has been rejected.
   */
  private authenticate(invalidateCurrent = false): Promise<string> {
    if (invalidateCurrent && this.accessToken) {
      // Never hand the rejected token out again, even if renewal fails below.
      this.saveTokens(null, this.refreshToken ?? null);
    }

    if (this.accessToken) {
      return Promise.resolve(this.accessToken);
    }

    if (!this.authPromise) {
      const now = Date.now();
      if (now < this.authBlockedUntil) {
        const seconds = Math.ceil((this.authBlockedUntil - now) / 1000);
        return Promise.reject(
          new Error(
            `Authentication paused after recent failures, retrying in ${seconds} s.`
          )
        );
      }
      this.authPromise = this.runExclusive(() => this.doAuthenticate());
    }
    return this.authPromise;
  }

  /** Runs an authentication attempt as the single in-flight one. */
  private runExclusive(fn: () => Promise<string>): Promise<string> {
    const promise = fn().finally(() => {
      if (this.authPromise === promise) {
        this.authPromise = null;
      }
    });
    this.authPromise = promise;
    return promise;
  }

  private async doAuthenticate(): Promise<string> {
    try {
      if (this.refreshToken) {
        try {
          return await this.refreshAccessToken();
        } catch (error) {
          if (!this.isRejection(error)) {
            throw error;
          }
          this.log("Refresh token rejected, falling back to full login.");
          this.saveTokens(null, null);
        }
      }

      return await this.loginWithKnownPasswords();
    } catch (error) {
      this.applyBackoff(error);
      throw error;
    }
  }

  /**
   * Tries the current password, then any other password a device was
   * configured with. The first one that works becomes the current password.
   */
  private async loginWithKnownPasswords(): Promise<string> {
    const candidates = [
      this.password,
      ...[...this.knownPasswords].filter((p) => p !== this.password),
    ];

    let lastError: unknown;
    for (const password of candidates) {
      try {
        return await this.loginWithPassword(password);
      } catch (error) {
        lastError = error;
        if (!this.isRejection(error)) {
          throw error;
        }
      }
    }
    throw lastError;
  }

  private async verifyPassword(password: string): Promise<void> {
    // Let any background attempt finish first so the two don't race.
    await this.authPromise?.catch(() => undefined);
    await this.runExclusive(() => this.loginWithPassword(password));
  }

  private async loginWithPassword(password: string): Promise<string> {
    const data: LoginRequest = { email: this.email, password };
    this.log("Attempting login.");

    try {
      const response = await axios.post<LoginResponse>(
        `${this.apiHost}/auth/auth/login`,
        data,
        { headers: this.authHeaders() }
      );

      if (!response.data.accessToken || !response.data.refreshToken) {
        throw new Error("Login response missing access or refresh token.");
      }

      this.saveTokens(response.data.accessToken, response.data.refreshToken);
      this.password = password;
      this.knownPasswords.add(password);
      this.resetBackoff();
      this.log(
        `Login successful. Token expires in ${response.data.accessTokenExpire} seconds.`
      );
      return response.data.accessToken;
    } catch (error) {
      this.error(`Login failed: ${this.describeError(error)}`);
      if (axios.isAxiosError(error) && error.response?.status === 401) {
        throw new LkAuthRejectedError("Invalid email or password.");
      }
      throw error;
    }
  }

  private async refreshAccessToken(): Promise<string> {
    if (!this.refreshToken) {
      throw new Error("No refresh token available.");
    }

    this.log("Attempting to refresh access token.");
    const data: RefreshRequest = { refreshToken: this.refreshToken };

    try {
      const response = await axios.post<LoginResponse>(
        `${this.apiHost}/auth/auth/refresh`,
        data,
        { headers: this.authHeaders() }
      );

      if (!response.data.accessToken || !response.data.refreshToken) {
        throw new Error(
          "Token refresh response missing access or refresh token."
        );
      }

      this.saveTokens(response.data.accessToken, response.data.refreshToken);
      this.resetBackoff();
      this.log(
        `Token refreshed successfully. New token expires in ${response.data.accessTokenExpire} seconds.`
      );
      return response.data.accessToken;
    } catch (error) {
      this.error(`Token refresh failed: ${this.describeError(error)}`);
      throw error;
    }
  }

  /** The API refused the credentials or token (as opposed to being unavailable). */
  private isRejection(error: unknown): boolean {
    if (error instanceof LkAuthRejectedError) {
      return true;
    }
    if (!axios.isAxiosError(error) || !error.response) {
      return false;
    }
    const status = error.response.status;
    return status >= 400 && status < 500 && status !== 429;
  }

  private applyBackoff(error: unknown): void {
    const response = axios.isAxiosError(error) ? error.response : undefined;
    let delayMs: number;

    if (response?.status === 429) {
      const retryAfter = Number(response.headers?.["retry-after"]);
      delayMs =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : this.nextBackoff();
    } else if (this.isRejection(error)) {
      // Repeated failed logins can get the account throttled by the API,
      // which then keeps rejecting it for as long as we keep trying.
      delayMs = this.nextBackoff();
    } else {
      delayMs = AUTH_TRANSIENT_COOLDOWN_MS;
    }

    this.authBlockedUntil = Date.now() + delayMs;
    this.error(
      `Pausing authentication for ${Math.round(delayMs / 1000)} s.`
    );
  }

  private nextBackoff(): number {
    const delay = this.authBackoffMs;
    this.authBackoffMs = Math.min(this.authBackoffMs * 2, AUTH_BACKOFF_MAX_MS);
    return delay;
  }

  private resetBackoff(): void {
    this.authBlockedUntil = 0;
    this.authBackoffMs = AUTH_BACKOFF_INITIAL_MS;
  }

  private describeError(error: unknown): string {
    if (axios.isAxiosError(error)) {
      return this.formatAxiosError(error);
    }
    return error instanceof Error ? error.message : String(error);
  }

  private authHeaders(): RawAxiosRequestHeaders {
    return {
      "Content-Type": "application/json",
      "Api-Version": "1.0",
      "Ocp-Apim-Subscription-Key": this.SUBSCRIPTION_KEY,
    };
  }

  private async makeAuthorizedRequest<T>(
    fullPath: string,
    method: Method = HttpMethod.GET,
    data?: unknown
  ): Promise<T> {
    let accessToken: string;
    try {
      accessToken = await this.authenticate();
    } catch (authError) {
      this.error(
        `Authentication failed before ${method} ${fullPath}: ${
          authError instanceof Error ? authError.message : String(authError)
        }`
      );
      throw new Error(
        `Authentication required for ${method} ${fullPath}, but login failed.`
      );
    }

    const fullUrl = `${this.apiHost}${fullPath}`;

    const config: AxiosRequestConfig = {
      method,
      url: fullUrl,
      headers: {
        Authorization: `Bearer ${accessToken}`,
      } as RawAxiosRequestHeaders,
      data,
    };

    this.log(`Making authorized ${method} request to: ${fullUrl}`);

    // Debug log for request
    if (this.debug) {
      const requestHeaders = { ...config.headers };
      if ("Authorization" in requestHeaders) {
        requestHeaders.Authorization = "Bearer ****";
      }

      this.log("DEBUG:", `REQUEST ${method} ${fullUrl}`);
      this.log("DEBUG:", `Headers: ${JSON.stringify(requestHeaders)}`);
      if (data) {
        this.log("DEBUG:", `Body: ${JSON.stringify(data)}`);
      }
    }

    try {
      const response: AxiosResponse<T> = await this.client(config);

      // Debug log for response
      if (this.debug) {
        this.log("DEBUG:", `RESPONSE ${method} ${fullUrl}`);
        this.log("DEBUG:", `Status: ${response.status}`);
        this.log("DEBUG:", `Data: ${JSON.stringify(response.data)}`);
      }

      return response.data;
    } catch (error) {
      const errorMsg = `Error during ${method} ${fullUrl}: ${
        error instanceof Error
          ? error.message
          : this.formatAxiosError(error as AxiosError)
      }`;

      this.error(errorMsg);
      throw error;
    }
  }

  async getUserInfo(): Promise<UserInfo> {
    return this.makeAuthorizedRequest<UserInfo>(
      "/auth/auth/user",
      HttpMethod.GET
    );
  }

  async getUserStructure(userId: string): Promise<RealEstateStructure[]> {
    return this.makeAuthorizedRequest<RealEstateStructure[]>(
      `/service/users/user/${encodeURIComponent(userId)}/structure/false`,
      HttpMethod.GET
    );
  }

  async getRealEstateTitle(realestateId: string): Promise<RealEstate> {
    return this.makeAuthorizedRequest<RealEstate>(
      `/service/structure/realestate/${encodeURIComponent(
        realestateId
      )}/title/false`,
      HttpMethod.GET
    );
  }

  async getRealEstateMeasurements(
    realestateId: string
  ): Promise<DeviceMeasurement[]> {
    return this.makeAuthorizedRequest<DeviceMeasurement[]>(
      `/service/structure/realestate/${encodeURIComponent(
        realestateId
      )}/measurements/false`,
      HttpMethod.GET
    );
  }

  async getRealEstateMachines(realestateId: string): Promise<DeviceTitle[]> {
    return this.makeAuthorizedRequest<DeviceTitle[]>(
      `/service/structure/realestate/${encodeURIComponent(
        realestateId
      )}/realestateMachines/false`,
      HttpMethod.GET
    );
  }

  async getArcHubConfiguration(serialNumber: string): Promise<ArcHubConfig> {
    return this.makeAuthorizedRequest<ArcHubConfig>(
      `/service/arc/hub/${encodeURIComponent(
        serialNumber
      )}/configuration/false`,
      HttpMethod.GET
    );
  }

  async getArcHubMeasurement(serialNumber: string): Promise<ArcHubMeasurement> {
    return this.makeAuthorizedRequest<ArcHubMeasurement>(
      `/service/arc/hub/${encodeURIComponent(serialNumber)}/measurement/false`,
      HttpMethod.GET
    );
  }

  async getArcHubStructure(serialNumber: string): Promise<HubStructure> {
    return this.makeAuthorizedRequest<HubStructure>(
      `/service/arc/hub/${encodeURIComponent(serialNumber)}/structure/false`,
      HttpMethod.GET
    );
  }

  async getArcSenseConfiguration(mac: string): Promise<ArcSenseConfig> {
    return this.makeAuthorizedRequest<ArcSenseConfig>(
      `/service/arc/sense/${encodeURIComponent(mac)}/configuration/false`,
      HttpMethod.GET
    );
  }

  async getArcSenseMeasurement(mac: string): Promise<ArcSenseMeasurement> {
    return this.makeAuthorizedRequest<ArcSenseMeasurement>(
      `/service/arc/sense/${encodeURIComponent(mac)}/measurement/true`,
      HttpMethod.GET
    );
  }

  async getCubicSecureConfiguration(
    serialNumber: string
  ): Promise<CubicSecureConfig> {
    return this.makeAuthorizedRequest<CubicSecureConfig>(
      `/service/cubic/secure/${encodeURIComponent(
        serialNumber
      )}/configuration/true`,
      HttpMethod.GET
    );
  }

  async getCubicSecureMeasurement(
    serialNumber: string
  ): Promise<CubicSecureMeasurement> {
    return this.makeAuthorizedRequest<CubicSecureMeasurement>(
      `/service/cubic/secure/${encodeURIComponent(
        serialNumber
      )}/measurement/true`,
      HttpMethod.GET
    );
  }

  async getCubicDetectorConfiguration(
    serialNumber: string
  ): Promise<CubicDetectorConfig> {
    return this.makeAuthorizedRequest<CubicDetectorConfig>(
      `/service/cubic/detector/${encodeURIComponent(
        serialNumber
      )}/configuration/false`,
      HttpMethod.GET
    );
  }

  async getCubicDetectorMeasurement(
    serialNumber: string
  ): Promise<CubicDetectorMeasurement> {
    return this.makeAuthorizedRequest<CubicDetectorMeasurement>(
      `/service/cubic/detector/${encodeURIComponent(
        serialNumber
      )}/measurement/true`,
      HttpMethod.GET
    );
  }

  async getDeviceInformation(
    deviceIdentity: string
  ): Promise<DeviceInformation> {
    return this.makeAuthorizedRequest<DeviceInformation>(
      `/service/devices/device/${encodeURIComponent(
        deviceIdentity
      )}/information/false`,
      HttpMethod.GET
    );
  }

  async getDeviceTitle(deviceIdentity: string): Promise<DeviceTitle> {
    return this.makeAuthorizedRequest<DeviceTitle>(
      `/service/devices/device/${encodeURIComponent(
        deviceIdentity
      )}/title/false`,
      HttpMethod.GET
    );
  }

  async validateToken(): Promise<boolean> {
    if (!this.accessToken) {
      this.log("Token validation check: No access token available.");
      return false;
    }
    try {
      this.log("Validating token by attempting to fetch user info...");
      await this.getUserInfo();
      this.log(
        "Token validation check: Successfully fetched user info, token appears valid."
      );
      return true;
    } catch (error) {
      const errorMsg = `Token validation check failed: ${
        error instanceof Error
          ? error.message
          : this.formatAxiosError(error as AxiosError)
      }`;
      this.error(errorMsg);
      return false;
    }
  }

  async updateArcSenseTemperature(
    mac: string,
    temperature: number
  ): Promise<boolean> {
    try {
      const data: SenseTemperatureDTO = { temperature };
      await this.makeAuthorizedRequest<SenseTemperatureDTO>(
        `/control/arc/sense/${encodeURIComponent(mac)}/temperature`,
        HttpMethod.POST,
        data
      );

      this.log(`Temperature for ${mac} updated to ${temperature}`);
      return true;
    } catch (error) {
      const errorMsg = `Failed to update temperature for ${mac}: ${this.formatAxiosError(
        error as AxiosError
      )}`;
      this.error(errorMsg);
      return false;
    }
  }

  async updateCubicSecureValveState(
    serialNumber: string,
    state: ValveState
  ): Promise<boolean> {
    try {
      const endpoint =
        state === ValveState.OPEN
          ? `/control/cubic/secure/${encodeURIComponent(
              serialNumber
            )}/valve/open`
          : `/control/cubic/secure/${encodeURIComponent(
              serialNumber
            )}/valve/close`;

      await this.makeAuthorizedRequest(endpoint, HttpMethod.POST);

      this.log(`Valve for ${serialNumber} set to ${state}`);
      return true;
    } catch (error) {
      const errorMsg = `Failed to update valve state for ${serialNumber}: ${this.formatAxiosError(
        error as AxiosError
      )}`;
      this.error(errorMsg);
      return false;
    }
  }

  /**
   * Temporarily disable leak detection (pause alarms) on a Cubic device.
   * Pass seconds=0 to cancel an active pause.
   */
  async disableCubicLeakDetection(
    serialNumber: string,
    seconds: number
  ): Promise<boolean> {
    try {
      const payload = { seconds };
      await this.makeAuthorizedRequest(
        `/control/cubic/${encodeURIComponent(
          serialNumber
        )}/disable-leak-detection`,
        HttpMethod.POST,
        payload
      );
      this.log(
        `Cubic leak detection disabled on ${serialNumber} for ${seconds} seconds`
      );
      return true;
    } catch (error) {
      const errorMsg = `Failed to disable Cubic leak detection for ${serialNumber}: ${this.formatAxiosError(
        error as AxiosError
      )}`;
      this.error(errorMsg);
      return false;
    }
  }

  /**
   * Get current user messages/notifications
   */
  async getUserMessages(): Promise<Notification[]> {
    return this.makeAuthorizedRequest<Notification[]>(
      "/messaging/api/messages/user",
      HttpMethod.GET
    );
  }

  /**
   * Get messages for a specific real estate
   */
  async getRealestateMessages(realestateId: string): Promise<Notification[]> {
    return this.makeAuthorizedRequest<Notification[]>(
      `/messaging/api/messages/realestate/${encodeURIComponent(realestateId)}`,
      HttpMethod.GET
    );
  }

  /**
   * Get messages for a specific product
   */
  async getProductMessages(productId: string): Promise<Notification[]> {
    return this.makeAuthorizedRequest<Notification[]>(
      `/messaging/api/messages/product/${encodeURIComponent(productId)}`,
      HttpMethod.GET
    );
  }

  /**
   * Get message data for a specific message ID
   */
  async getMessageData(messageId: number): Promise<unknown> {
    return this.makeAuthorizedRequest<unknown>(
      `/messaging/api/messages/${messageId}/data`,
      HttpMethod.GET
    );
  }

  /**
   * Get read status for a specific message
   */
  async getMessageReadStatus(messageId: number): Promise<boolean> {
    return this.makeAuthorizedRequest<boolean>(
      `/messaging/api/messages/${messageId}/read`,
      HttpMethod.GET
    );
  }

  /**
   * Mark a message as read
   */
  async markMessageAsRead(messageId: number): Promise<boolean> {
    return this.makeAuthorizedRequest<boolean>(
      `/messaging/api/messages/${messageId}/read`,
      HttpMethod.POST,
      messageId
    );
  }

  private formatAxiosError(error: AxiosError): string {
    if (error.response) {
      const status = error.response.status;
      let responseData = error.response.data;
      if (typeof responseData === "object" && responseData !== null) {
        try {
          responseData = JSON.stringify(responseData);
        } catch (e) {
          responseData = "(Could not stringify response data)";
        }
      }
      return `Status ${status} - Response: ${
        responseData || "(No response data)"
      }`;
    }

    if (error.request) {
      return "No response received from server.";
    }

    return `Error setting up request: ${error.message}`;
  }
}

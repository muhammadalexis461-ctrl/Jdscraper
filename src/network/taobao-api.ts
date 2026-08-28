import axios, { AxiosRequestConfig } from 'axios';
import crypto from 'crypto';
import { logger } from '../logging';
import { withRetry, classifyError, ErrorCategory } from '../retry';
import { TaobaoItemDetail } from '../types/taobao';

const APP_KEY = '12574478';
const H5_API_URL = 'https://h5api.m.taobao.com/h5/mtop.taobao.detail.getdetail/6.0/';

interface H5Token {
  token: string;
  cookie: string;
}

export class TaobaoApiClient {
  private session = axios.create({
    timeout: 15000,
    headers: {
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
      'Accept': '*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'Referer': 'https://h5.m.taobao.com/',
    },
  });

  private tokenCache: Map<string, H5Token> = new Map();

  /**
   * Fetch item detail from Taobao H5 API.
   * This uses the same endpoint as the mobile web site.
   * No login required — works with guest cookies.
   */
  async fetchItemDetail(itemId: string): Promise<{
    success: boolean;
    data?: TaobaoItemDetail;
    statusCode?: number;
    latencyMs: number;
    retries: number;
    error?: string;
    bytesReceived?: number;
  }> {
    const startTime = Date.now();

    const result = await withRetry(
      async () => {
        // Step 1: Get or refresh H5 token
        const token = await this.getH5Token(itemId);

        // Step 2: Build request with sign
        const t = Date.now().toString();
        const data = JSON.stringify({ itemNumId: itemId });
        const sign = this.generateSign(token.token, t, APP_KEY, data);

        const params = new URLSearchParams({
          jsv: '2.6.1',
          appKey: APP_KEY,
          t,
          sign,
          api: 'mtop.taobao.detail.getdetail',
          v: '6.0',
          type: 'jsonp',
          dataType: 'jsonp',
          callback: 'mtopjsonp1',
          data,
        });

        const url = `${H5_API_URL}?${params.toString()}`;

        const response = await this.session.get(url, {
          headers: {
            Cookie: token.cookie,
            'x-requested-with': 'XMLHttpRequest',
          },
          responseType: 'text',
        });

        const bytesReceived = typeof response.data === 'string' ? response.data.length : JSON.stringify(response.data).length;

        if (response.status !== 200) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        // Parse JSONP: mtopjsonp1({...})
        const jsonp = response.data as string;
        const match = jsonp.match(/^mtopjsonp1\((.*)\)$/s);
        if (!match) {
          // Check if it's an anti-bot response
          if (jsonp.includes('FAIL_SYS_TOKEN_EXOIRED') || jsonp.includes('令牌过期')) {
            this.tokenCache.delete(itemId);
            throw new Error('TOKEN_EXPIRED: H5 token expired');
          }
          if (jsonp.includes('FAIL_SYS_TRAFFIC_LIMIT') || jsonp.includes('系统繁忙')) {
            throw new Error('RATE_LIMIT: Traffic limit');
          }
          if (jsonp.includes('FAIL_SYS_USER_VALIDATE') || jsonp.includes('访问被拒绝')) {
            throw new Error('BLOCKED: User validation required');
          }
          throw new Error(`Invalid JSONP response: ${jsonp.slice(0, 200)}`);
        }

        const parsed = JSON.parse(match[1]);

        if (!parsed.ret || !parsed.ret[0] || !parsed.ret[0].includes('SUCCESS')) {
          const retMsg = parsed.ret?.[0] || 'Unknown error';
          if (retMsg.includes('TOKEN') || retMsg.includes('令牌')) {
            this.tokenCache.delete(itemId);
            throw new Error(`TOKEN_EXPIRED: ${retMsg}`);
          }
          throw new Error(`API error: ${retMsg}`);
        }

        const detail = this.parseDetailData(itemId, parsed.data);
        return { detail, bytesReceived };
      },
      {
        maxRetries: 3,
        baseDelayMs: 2000,
        maxDelayMs: 15000,
        backoffMultiplier: 2,
      },
      `taobao-detail-${itemId}`
    );

    const latencyMs = Date.now() - startTime;

    if (!result.success) {
      const category = classifyError(result.error);
      return {
        success: false,
        latencyMs,
        retries: result.retries,
        error: result.error?.message,
      };
    }

    return {
      success: true,
      data: result.result?.detail,
      statusCode: 200,
      latencyMs,
      retries: result.retries,
      bytesReceived: result.result?.bytesReceived,
    };
  }

  /**
   * Get H5 token by making a dummy request.
   * The first request returns a token in the Set-Cookie header.
   */
  private async getH5Token(itemId: string): Promise<H5Token> {
    const cached = this.tokenCache.get(itemId);
    if (cached) return cached;

    // Make a dummy request to get the token cookie
    const t = Date.now().toString();
    const data = JSON.stringify({ itemNumId: itemId });
    // Dummy sign — the API will reject it but set the cookie
    const dummySign = 'a'.repeat(32);

    const params = new URLSearchParams({
      jsv: '2.6.1',
      appKey: APP_KEY,
      t,
      sign: dummySign,
      api: 'mtop.taobao.detail.getdetail',
      v: '6.0',
      type: 'jsonp',
      dataType: 'jsonp',
      callback: 'mtopjsonp1',
      data,
    });

    const url = `${H5_API_URL}?${params.toString()}`;
    const response = await this.session.get(url, { responseType: 'text' });

    // Extract _m_h5_tk from cookies
    const setCookie = response.headers['set-cookie'];
    let cookieStr = '';
    if (setCookie) {
      cookieStr = setCookie.map(c => c.split(';')[0]).join('; ');
    }

    // Also check response body for token hint
    const tokenMatch = cookieStr.match(/_m_h5_tk=([^_]+)/);
    if (!tokenMatch) {
      throw new Error('Failed to obtain H5 token — anti-bot protection may be active');
    }

    const token: H5Token = {
      token: tokenMatch[1],
      cookie: cookieStr,
    };

    this.tokenCache.set(itemId, token);
    return token;
  }

  /**
   * Generate Taobao H5 API sign.
   * sign = MD5(token + t + appKey + data)
   */
  private generateSign(token: string, t: string, appKey: string, data: string): string {
    const str = token + t + appKey + data;
    return crypto.createHash('md5').update(str).digest('hex');
  }

  /**
   * Parse the nested Taobao detail response into a flat structure.
   */
  private parseDetailData(itemId: string, data: Record<string, unknown>): TaobaoItemDetail {
    const item = (data.item as Record<string, unknown>) || {};
    const seller = (data.seller as Record<string, unknown>) || {};
    const skuBase = (data.skuBase as Record<string, unknown>) || { props: [], skus: [] };
    const skuCore = ((data.skuCore as Record<string, unknown>)?.sku2info as Record<string, unknown>) || {};
    const props = ((data.props as Record<string, unknown>)?.groupProps as unknown[])?.[0] as Record<string, unknown> || [];

    // Parse apiStack for price/stock
    let apiStackData: any = {};
    if (data.apiStack && Array.isArray(data.apiStack) && data.apiStack[0]) {
      try {
        apiStackData = JSON.parse(data.apiStack[0].value || '{}');
      } catch {
        apiStackData = {};
      }
    }

    const priceInfo = apiStackData.price?.price?.priceText || item.price?.priceText || '';
    const originalPriceInfo = apiStackData.price?.extraPrices?.[0]?.priceText || '';

    // Build SKU list
    const skus: TaobaoItemDetail['skuBase']['skus'] = skuBase.skus || [];

    // Determine platform
    const isTmall = seller.sellerType === 'B' || (data.feature?.tmwOverseasScene !== undefined);
    const platform = isTmall ? 'tmall' : 'taobao';

    return {
      itemId,
      title: item.title || '',
      images: (item.images || []).map((img: string) => img.startsWith('http') ? img : `https:${img}`),
      videos: (item.videos || []).map((v: any) => ({
        videoId: v.videoId || '',
        url: v.url || '',
        thumbnail: v.videoThumbnailURL || '',
      })),
      price: {
        priceMoney: item.price?.priceMoney || priceInfo,
        priceText: priceInfo || item.price?.priceText || '',
      },
      originalPrice: originalPriceInfo ? {
        priceMoney: originalPriceInfo,
        priceText: originalPriceInfo,
      } : undefined,
      vagueSellCount: item.vagueSellCount,
      category: undefined, // Not directly available in H5 API
      shopInfo: {
        shopId: seller.shopId || '',
        shopName: seller.shopName || '',
        sellerId: seller.sellerId || seller.userId || '',
        sellerNick: seller.sellerNick || '',
        sellerType: seller.sellerType || 'C',
        creditLevel: seller.creditLevel,
        creditLevelIcon: seller.creditLevelIcon,
        evaluates: (seller.evaluates || []).map((e: any) => ({
          title: e.title,
          score: e.score,
          level: e.level,
          levelText: e.levelText,
          type: e.type,
        })),
        pcShopUrl: seller.pcShopUrl ? (seller.pcShopUrl.startsWith('http') ? seller.pcShopUrl : `https:${seller.pcShopUrl}`) : undefined,
        shopIcon: seller.shopIcon ? (seller.shopIcon.startsWith('http') ? seller.shopIcon : `https:${seller.shopIcon}`) : undefined,
      },
      skuBase: {
        props: (skuBase.props || []).map((p: any) => ({
          pid: p.pid,
          name: p.name,
          values: (p.values || []).map((v: any) => ({
            vid: v.vid,
            name: v.name,
            image: v.image ? (v.image.startsWith('http') ? v.image : `https:${v.image}`) : undefined,
          })),
        })),
        skus: skus.map((s: any) => ({
          skuId: s.skuId,
          propPath: s.propPath,
        })),
      },
      skuCore,
      props: props.map((p: any) => ({
        name: p.name || p.key || '',
        value: p.value || p.val || '',
      })).filter((p: any) => p.name && p.value),
      reviews: undefined, // Fetched separately
      reviewCount: undefined,
      platform,
      itemUrl: platform === 'tmall'
        ? `https://detail.tmall.com/item.htm?id=${itemId}`
        : `https://item.taobao.com/item.htm?id=${itemId}`,
    };
  }

  clearCache(): void {
    this.tokenCache.clear();
  }
}

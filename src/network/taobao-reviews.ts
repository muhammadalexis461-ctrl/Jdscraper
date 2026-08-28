import axios from 'axios';
import { logger } from '../logging';
import { withRetry } from '../retry';
import { TaobaoReview } from '../types/taobao';

export class TaobaoReviewClient {
  private session = axios.create({
    timeout: 15000,
    headers: {
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
      'Accept': '*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'Referer': 'https://h5.m.taobao.com/',
    },
  });

  /**
   * Fetch first page of reviews for a Taobao/Tmall item.
   * Uses the public rate/list_detail_rate endpoint.
   */
  async fetchReviews(itemId: string, isTmall: boolean): Promise<{
    success: boolean;
    reviews?: TaobaoReview[];
    reviewCount?: number;
    error?: string;
  }> {
    const result = await withRetry(
      async () => {
        let url: string;
        let responseType: string;

        if (isTmall) {
          // Tmall review endpoint
          url = `https://rate.tmall.com/list_detail_rate.htm?itemId=${itemId}&sellerId=1&currentPage=1&order=1&content=1&callback=jsonp_reviews`;
          responseType = 'text';
        } else {
          // Taobao review endpoint
          url = `https://rate.taobao.com/feedRateList.htm?auctionNumId=${itemId}&currentPageNum=1&pageSize=20&orderType=sort_weight&callback=jsonp_reviews`;
          responseType = 'text';
        }

        const response = await this.session.get(url, { responseType: responseType as any });

        if (response.status !== 200) {
          throw new Error(`HTTP ${response.status}`);
        }

        const jsonp = response.data as string;

        // Parse JSONP
        const match = jsonp.match(/jsonp_reviews\((.*)\)/s);
        if (!match) {
          // Some endpoints return plain JSON
          try {
            const plain = JSON.parse(jsonp);
            return this.parseReviews(plain, isTmall);
          } catch {
            throw new Error('Invalid review response format');
          }
        }

        const parsed = JSON.parse(match[1]);
        return this.parseReviews(parsed as Record<string, unknown>, isTmall);
      },
      {
        maxRetries: 2,
        baseDelayMs: 1000,
        maxDelayMs: 5000,
        backoffMultiplier: 2,
      },
      `taobao-reviews-${itemId}`
    );

    if (!result.success) {
      return {
        success: false,
        error: result.error?.message || 'Unknown error',
      };
    }

    return {
      success: true,
      reviews: result.result?.reviews,
      reviewCount: result.result?.reviewCount,
    };
  }

  private parseReviews(data: Record<string, unknown>, isTmall: boolean): { reviews: TaobaoReview[]; reviewCount?: number } {
    if (isTmall) {
      const rateDetail = data.rateDetail || {};
      const rateList = rateDetail.rateList || [];
      const reviewCount = rateDetail.paginator?.items || rateDetail.rateCount?.total;

      return {
        reviews: rateList.map((r: any) => ({
          rateId: r.id || r.rateId || '',
          buyerNick: r.displayUserNick || r.buyerNick || '',
          rateContent: r.rateContent || '',
          rateDate: r.rateDate || '',
          skuInfo: r.auctionSku || r.skuInfo || undefined,
          displayRatePic: r.displayRatePic || undefined,
          auctionSku: r.auctionSku || undefined,
        })),
        reviewCount,
      };
    } else {
      // Taobao format
      const comments = data.comments || [];
      const reviewCount = data.total || data.totalCount;

      return {
        reviews: comments.map((r: any) => ({
          rateId: r.rateId || r.id || '',
          buyerNick: r.user?.nick || r.buyerNick || '',
          rateContent: r.content || r.rateContent || '',
          rateDate: r.date || r.rateDate || '',
          skuInfo: r.auction?.sku || r.skuInfo || undefined,
          displayRatePic: undefined,
          auctionSku: r.auction?.sku || undefined,
        })),
        reviewCount,
      };
    }
  }
}

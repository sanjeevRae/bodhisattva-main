/**
 * Admin SPA types — mirror the server response views (Phase 2 auth,
 * Phase 3 CMS/media, Phase 4 users delta). Kept in sync by hand with:
 *  - server/src/modules/auth/service.ts        PublicUser
 *  - server/src/modules/cms/service.ts         PageAdminView, DraftView,
 *                                              SectionView, RevisionView,
 *                                              MenuView, SettingView
 *  - server/src/modules/media/media.service.ts MediaAssetView, MediaFolderView
 *  - server/src/modules/invitations/…          InvitationView
 *  - server/src/modules/roles/roles.service.ts RoleView, UserListItem
 */

import type { ImagePlacement } from "../app/lib/image-placement";

export interface MeUser {
  id: number;
  name: string;
  email: string;
  roles: string[];
}

export type AuthLevel = "full" | "mfa_pending" | "enrolment_required";

export interface LoginResponse {
  user: { id: number; name: string; email: string; phone: string | null; roles: string[] };
  authLevel: AuthLevel;
  mfaRequired?: boolean;
  mfaEnrolmentRequired?: boolean;
  csrfToken: string;
}

export interface MeResponse {
  permissions: string[];
  user: MeUser;
  authLevel: AuthLevel;
  csrfToken: string;
}

export interface PageAdmin {
  id: number;
  slug: string;
  title: string;
  status: string;
  isSystem: boolean;
  seoTitle: string | null;
  metaDescription: string | null;
  ogImageMediaId: number | null;
  draftRevisionId: number | null;
  publishedRevisionId: number | null;
  publishedAt: string | null;
  hasUnpublishedChanges: boolean;
  createdBy: number | null;
  updatedBy: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface DraftSection {
  id: number;
  type: string;
  sortOrder: number;
  isVisible: boolean;
  config: Record<string, any>;
  design: Record<string, any> | null;
}

export interface Draft {
  pageId: number;
  revisionId: number;
  revisionNo: number;
  version: number;
  sections: DraftSection[];
}

export interface Revision {
  id: number;
  revisionNo: number;
  version: number;
  label: string | null;
  createdBy: number | null;
  createdAt: string;
  isDraft: boolean;
  isPublished: boolean;
  sectionCount: number;
}

export interface MenuItem {
  id: number;
  label: string;
  linkType: "PAGE" | "EXTERNAL" | "ANCHOR";
  pageId: number | null;
  slug: string | null;
  path: string | null;
  url: string | null;
  sortOrder: number;
  isVisible: boolean;
}

export interface Menu {
  code: string;
  name: string;
  items: MenuItem[];
}

export interface Setting {
  key: string;
  value: unknown;
  isPublic: boolean;
  updatedAt: string;
}

export interface MediaAsset {
  id: number;
  folderId: number | null;
  storageName: string;
  originalName: string | null;
  mimeType: string;
  fileSize: number;
  width: number | null;
  height: number | null;
  altText: string | null;
  caption: string | null;
  uploadedBy: number | null;
  createdAt: string;
  updatedAt: string;
  urls: { master: string; thumb: string | null; medium: string | null };
}

export interface MediaFolder {
  id: number;
  name: string;
  parentId: number | null;
  createdAt: string;
}

export interface Invitation {
  id: number;
  email: string;
  role: string;
  status: "PENDING" | "ACCEPTED" | "REVOKED" | "EXPIRED";
  invitedBy: number;
  expiresAt: string;
  acceptedAt: string | null;
  acceptedUserId: number | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface RoleInfo {
  code: string;
  name: string;
  description: string | null;
  permissions: string[];
}

export interface AdminUser {
  id: number;
  email: string;
  displayName: string;
  status: string;
  roles: string[];
  lastLoginAt: string | null;
}

export interface PageMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  /** Visits list only: people across the whole filtered set. */
  totalPeople?: number;
}

/** Plan Visit booking (migration 0028) — mirrors the server view. */
export interface VisitBooking {
  id: number;
  bookingCode: string;
  visitDate: string;
  visitorType: string;
  visitorCount: number;
  fullName: string;
  /** Null for desk bookings taken without an email address. */
  email: string | null;
  phone: string;
  guideRequested: boolean;
  unitPrice: string;
  guideFee: string;
  totalAmount: string;
  bookingStatus: string;
  paymentStatus: string;
  checkedInAt: string | null;
  checkedInBy: number | null;
  /** Admin who took a desk booking; null for website bookings. */
  createdBy: number | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Ticketing stats (migration 0029) — mirrors the server view. */
export interface VisitStats {
  today: string;
  expectedToday: { bookings: number; people: number };
  checkedInToday: { bookings: number; people: number };
  unpaidToday: { bookings: number; people: number; amount: string };
  next7Days: { bookings: number; people: number };
  allTime: { bookings: number; people: number };
}

/** Desk create / edit payloads for visit bookings. */
export interface VisitBookingInput {
  fullName: string;
  phone: string;
  email?: string;
  visitDate: string;
  visitorType: "INDIVIDUAL" | "GROUP";
  visitorCount: number;
  guideRequested: boolean;
  notes?: string;
  paymentStatus?: "UNPAID" | "PAID" | "WAIVED";
  sendEmail?: boolean;
  allowDateOverride?: boolean;
}

export interface VisitBookingPatch {
  fullName?: string;
  phone?: string;
  email?: string;
  notes?: string;
  visitDate?: string;
  visitorType?: "INDIVIDUAL" | "GROUP";
  visitorCount?: number;
  guideRequested?: boolean;
  allowDateOverride?: boolean;
}

export interface PublicPage {
  slug: string;
  title: string;
  seoTitle: string | null;
  metaDescription: string | null;
  ogImageMediaId: number | null;
  publishedAt: string | null;
  sections: Array<{
    type: string;
    sortOrder: number;
    config: Record<string, any>;
    design: Record<string, any> | null;
  }>;
  preview?: boolean;
  revisionId?: number;
}

// ---------------------------------------------------------------------------
// Museum module admin records (Phase 5) — mirror the admin views in
// server/src/modules/museum/service.ts (full table rows, camelCase).
// ---------------------------------------------------------------------------

export interface CollectionAdmin {
  id: number;
  slug: string;
  name: string;
  category: string | null;
  periodLabel: string | null;
  description: string | null;
  history: string | null;
  coverMediaId: number | null;
  imageUrl: string | null;
  imageAlt: string | null;
  /** Cover placement (migration 0024); null = centred default. */
  coverPlacement: ImagePlacement | null;
  itemCount: number | null;
  isFeatured: boolean;
  isPublished: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface ExhibitionAdmin {
  id: number;
  slug: string;
  title: string;
  description: string | null;
  coverMediaId: number | null;
  imageUrl: string | null;
  imageAlt: string | null;
  /** Cover placement (migration 0024); null = centred default. */
  coverPlacement: ImagePlacement | null;
  location: string | null;
  curator: string | null;
  category: string | null;
  startsOn: string | null;
  endsOn: string | null;
  /** UPCOMING | CURRENT | PAST */
  status: string;
  coverAspect: string | null;
  isFeatured: boolean;
  isPublished: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface GalleryItemAdmin {
  id: number;
  mediaId: number;
  exhibitionId: number | null;
  title: string | null;
  caption: string | null;
  category: string | null;
  year: number | null;
  sortOrder: number;
  isPublished: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface NewsCategoryAdmin {
  id: number;
  slug: string;
  name: string;
  colorToken: string | null;
  createdAt: string;
}

export interface NewsArticleAdmin {
  id: number;
  slug: string;
  categoryId: number | null;
  /** Nested category when the API includes it; categoryId is canonical. */
  category?: { id: number; name: string; slug: string } | null;
  title: string;
  outlet: string | null;
  author: string | null;
  articleType: string | null;
  summary: string | null;
  publishedOn: string | null;
  externalUrl: string | null;
  documentMediaId: number | null;
  coverMediaId: number | null;
  imageUrl: string | null;
  imageAlt: string | null;
  isPublished: boolean;
  isFeatured: boolean;
  /** Press-archive (N1) list enrichments. */
  hasPdf: boolean;
  pdfOriginalName: string | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * The original newspaper-clipping PDF attached to an article, as the
 * API's attachment view returns it (upload time is `createdAt`).
 */
export interface NewsPdfAttachmentAdmin {
  id: number;
  originalName: string | null;
  fileSize: number | null;
  createdAt: string | null;
}

/** A news tag as the API returns it (the editor edits tag names). */
export interface NewsTagRef {
  id: number;
  name: string;
  slug: string;
}

/** Full article for the editor: list fields + body, tags and PDF info. */
export interface NewsArticleDetailAdmin extends NewsArticleAdmin {
  content: string | null;
  tags: NewsTagRef[];
  attachment: NewsPdfAttachmentAdmin | null;
}

export interface NewsArticleListParams {
  page?: number;
  pageSize?: number;
  search?: string;
  categoryId?: number;
  status?: "published" | "draft" | "all";
  featured?: boolean;
  hasPdf?: boolean;
  sort?: string;
}

export interface NewsBulkResultItem {
  id: number;
  ok: boolean;
  error?: string;
}

export interface NewsPreviewAdmin {
  token: string;
  url: string;
  expiresAt: string;
}

export interface FoundationProgramAdmin {
  id: number;
  slug: string;
  name: string;
  category: string | null;
  description: string | null;
  impactLabel: string | null;
  iconName: string | null;
  coverMediaId: number | null;
  imageUrl: string | null;
  imageAlt: string | null;
  isFeatured: boolean;
  isPublished: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface TestimonialAdmin {
  id: number;
  quote: string;
  authorName: string;
  authorRole: string | null;
  avatarMediaId: number | null;
  imageUrl: string | null;
  imageAlt: string | null;
  /** Stored verbatim — the renderer matches "foundation" | "curator". */
  context: string;
  isPublished: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Store (Phase 6) — admin payloads are the raw store rows: money fields
// are DECIMAL strings in rupees ("4500.00") exactly as the API returns
// them; the screens convert to/from rupee form inputs.
// ---------------------------------------------------------------------------

export interface ProductCategoryAdmin {
  id: number;
  slug: string;
  name: string;
  description: string | null;
  sortOrder: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProductAdmin {
  id: number;
  categoryId: number | null;
  slug: string;
  sku: string | null;
  name: string;
  shortDescription: string | null;
  description: string | null;
  /** DECIMAL string, rupees. */
  price: string;
  /** DECIMAL string, rupees; null = not on sale. */
  salePrice: string | null;
  stockQty: number;
  trackInventory: boolean;
  status: "DRAFT" | "ACTIVE" | "ARCHIVED" | string;
  isFeatured: boolean;
  createdBy: number | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  categorySlug: string | null;
  reservedQty: number;
  availableQty: number;
  image: { url: string; alt: string } | null;
}

export interface ProductImageAdmin {
  id: number;
  productId: number;
  mediaId: number | null;
  imageUrl: string | null;
  altText: string | null;
  /** Per-usage placement (0025); null = centred default. */
  placement: ImagePlacement | null;
  sortOrder: number;
  isPrimary: boolean;
  createdAt: string;
}

export interface ProductVariantAdmin {
  id: number;
  productId: number;
  sku: string | null;
  name: string;
  /** DECIMAL string, rupees; may be negative. */
  priceDelta: string;
  stockQty: number;
  isActive: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface InventoryVariantSummary {
  variantId: number;
  name: string;
  stockQty: number;
  reservedQty: number;
  availableQty: number;
}

export interface InventoryMovementAdmin {
  id: number;
  productId: number;
  variantId: number | null;
  movementType: string;
  quantity: number;
  balanceAfter: number | null;
  orderId: number | null;
  actorId: number | null;
  reason: string | null;
  createdAt: string;
}

export interface InventorySummaryAdmin {
  productId: number;
  stockQty: number;
  reservedQty: number;
  availableQty: number;
  variants: InventoryVariantSummary[];
  /** Ledger page (present on the GET response). */
  items?: InventoryMovementAdmin[];
}

// ---------------------------------------------------------------------------
// Orders & invoices (Phase 7) — payloads of server/src/modules/orders.
// Money is integer paisa; timestamps are ISO strings.
// ---------------------------------------------------------------------------

export interface OrderItemAdmin {
  id: number;
  productId: number | null;
  variantId: number | null;
  name: string;
  variantName: string | null;
  sku: string | null;
  unitPricePaisa: number;
  quantity: number;
  lineTotalPaisa: number;
}

export interface OrderDeliveryAdmin {
  recipientName: string;
  phone: string;
  addressLine: string;
  city: string;
  district: string | null;
  postalCode: string | null;
  notes: string | null;
}

export interface OrderAdmin {
  id: number;
  orderNumber: string;
  status: string;
  paymentMethod: string;
  currency: string;
  subtotalPaisa: number;
  shippingFeePaisa: number;
  discountTotalPaisa: number;
  taxTotalPaisa: number;
  grandTotalPaisa: number;
  customerEmail: string;
  delivery: OrderDeliveryAdmin;
  items: OrderItemAdmin[];
  placedAt: string;
}

/** Admin list row: the order view + owner id + queue age (ms since placed). */
export interface AdminOrderListItem extends OrderAdmin {
  userId: number;
  ageMs: number;
}

export interface OrderHistoryEntry {
  id: number;
  fromStatus: string | null;
  toStatus: string;
  actorId: number | null;
  actorRole: string | null;
  reason: string | null;
  createdAt: string;
}

export interface InvoiceAdmin {
  id: number;
  invoiceNumber: string;
  orderId: number;
  orderNumber: string;
  templateVersionId: number | null;
  currency: string;
  subtotalPaisa: number;
  shippingFeePaisa: number;
  discountTotalPaisa: number;
  taxTotalPaisa: number;
  grandTotalPaisa: number;
  /** PENDING | SENT | FAILED — mirrors the email outbox row. */
  emailStatus: string;
  issuedAt: string;
  issuedBy: number | null;
}

export interface AdminOrderDetail {
  order: OrderAdmin & { userId: number };
  customer: { userId: number; email: string };
  history: OrderHistoryEntry[];
  invoice: InvoiceAdmin | null;
}

export interface InvoiceTemplateConfigAdmin {
  companyName: string;
  companyAddress: string;
  companyPhone: string | null;
  companyEmail: string | null;
  taxRegistrationNumber: string | null;
  logoMediaId: number | null;
  invoicePrefix: string;
  primaryColor: string;
  accentColor: string;
  footerText: string | null;
  termsText: string | null;
  show: {
    logo: boolean;
    companyPhone: boolean;
    companyEmail: boolean;
    taxRegistrationNumber: boolean;
    deliveryAddress: boolean;
    paymentMethod: boolean;
    terms: boolean;
    footer: boolean;
  };
}

export interface InvoiceTemplateVersionAdmin {
  id: number;
  versionNo: number;
  config: InvoiceTemplateConfigAdmin;
  createdBy: number | null;
  createdAt: string;
}

export interface InvoiceTemplateStateAdmin {
  template: {
    id: number;
    name: string;
    isActive: boolean;
    currentVersionId: number | null;
  };
  versions: InvoiceTemplateVersionAdmin[];
  activeVersion: InvoiceTemplateVersionAdmin | null;
}

export interface AuditLogAdmin {
  id: number;
  actorId: number | null;
  actorEmail: string | null;
  actorRole: string | null;
  action: string;
  targetType: string | null;
  targetId: number | null;
  /** SUCCESS | FAILURE | DENIED */
  result: string;
  ipAddress: string | null;
  userAgent: string | null;
  metadata: unknown;
  createdAt: string;
}

export interface PolicyAdmin {
  slug: string;
  title: string;
  bodyHtml: string;
  version: number;
  updatedAt: string;
  updatedBy: number | null;
  revisionsCount: number;
}

export interface PolicyRevision {
  id: number;
  slug: string;
  title: string;
  version: number;
  savedBy: number | null;
  createdAt: string;
}

export interface PolicyRevisionDetail extends PolicyRevision {
  bodyHtml: string;
}

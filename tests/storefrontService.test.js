import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activeStorefrontDraft,
  createDraftRevision,
  createGeneratedDraftRevision,
  createPublishedRevision,
  serializePublishedStorefront,
  serializeStorefrontRevision,
  serializeStorefrontDrafts,
  storefrontDrafts,
} from '../services/publicProfile/storefrontService.js';
import {
  generateStorefrontDraftSchema,
  saveStorefrontDraftSchema,
} from '../schemas/publicProfileSchemas.js';
import {
  allowedStorefrontBlockTypes,
  validateStorefrontDraftForRole,
} from '../services/publicProfile/storefrontValidation.js';
import { generateDefaultStorefrontBlocks } from '../services/publicProfile/storefrontAiGenerationService.js';
import {
  mergeProfileTestimonials,
  isDeletedPublicPageRecord,
  serializeProfileFeedback,
  toProfessionalProfileSummary,
} from '../services/publicProfile/professionalDashboardService.js';

test('soft-deleted page records do not hydrate a fallback builder page', () => {
  assert.equal(isDeletedPublicPageRecord({
    enabled: false,
    storefront: { draft: null, drafts: [], published: null },
    services: [],
    practice_areas: [],
  }), true);
  assert.equal(isDeletedPublicPageRecord({
    enabled: false,
    storefront: { drafts: [{ template: { id: 'lawyer-investor' } }] },
  }), false);
});

test('storefront draft validation accepts bounded structured content', () => {
  const { error, value } = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{
        id: 'hero',
        type: 'hero',
        data: {
          enabled: true,
          content: { heading: 'A business', image_url: 'https://cdn.example.com/hero.jpg' },
          layout: {
            alignment: 'center',
            padding: 'large',
            width: 'contained',
            columns: '4',
            animationType: 'slide-up',
            animationTrigger: 'scroll',
            animationDuration: 'medium',
            animationDelay: '160',
            animationIntensity: 'subtle',
          },
          style: { background: '#112233', textColor: '#ffffff', radius: 'large', shadow: 'medium' },
        },
      }],
      brandKit: { primary_color: '#112233' },
      template: { id: 'modern', version: '1' },
    },
  });

  assert.equal(error, undefined);
  assert.equal(value.draft.blocks[0].data.content.heading, 'A business');
  assert.equal(value.draft.blocks[0].data.layout.columns, '4');
  assert.equal(value.draft.blocks[0].data.layout.animationType, 'slide-up');
});

test('storefront draft validation accepts safe element editing data on site and page blocks', () => {
  const block = {
    id: 'hero',
    type: 'hero',
    data: {
      layout: {
        elementStyles: {
          'block:text': {
            fontSize: '32px',
            fontWeight: '700',
            color: '#112233',
            linkHref: '/contact',
          },
        },
        richText: { 'block:text': '<p><strong>A local business</strong></p>' },
        chrome: { background: '#ffffff', radius: '16px', marginY: '24px' },
      },
    },
  };
  const result = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [block],
      template: { id: 'agent-premium-estate' },
      website: {
        pages: [{
          id: 'home',
          name: 'Home',
          slug: 'home',
          type: 'home',
          blocks: [block],
        }],
      },
    },
  });

  assert.equal(result.error, undefined);
  assert.deepEqual(result.value.draft.blocks[0].data.layout.elementStyles, block.data.layout.elementStyles);
  assert.deepEqual(
    result.value.draft.website.pages[0].blocks[0].data.layout.chrome,
    block.data.layout.chrome,
  );
});

test('storefront element editing validation rejects unsafe and unsupported style data', () => {
  const draftWithStyle = (style) => ({
    draft: {
      blocks: [{
        id: 'hero',
        type: 'hero',
        data: { layout: { elementStyles: { 'block:text': style } } },
      }],
    },
  });

  assert.ok(saveStorefrontDraftSchema.validate(
    draftWithStyle({ color: 'url(javascript:alert(1))' }),
  ).error);
  assert.ok(saveStorefrontDraftSchema.validate(
    draftWithStyle({ unsupportedProperty: 'value' }),
  ).error);
  assert.ok(saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{
        id: 'hero',
        type: 'hero',
        data: { layout: { richText: { 'block:text': '<script>alert(1)</script>' } } },
      }],
    },
  }).error);
});

test('storefront CTA layout only accepts inline or stacked buttons', () => {
  for (const buttonLayout of ['inline', 'stacked']) {
    const result = saveStorefrontDraftSchema.validate({
      draft: {
        blocks: [{ id: 'cta', type: 'cta', data: { layout: { buttonLayout } } }],
      },
    });
    assert.equal(result.error, undefined);
  }
  assert.ok(saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{ id: 'cta', type: 'cta', data: { layout: { buttonLayout: 'grid' } } }],
    },
  }).error);
});

test('save contract accepts optional optimistic revision metadata', () => {
  const result = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{ id: 'hero', type: 'hero', data: {} }],
      revision_id: 'revision-from-read',
      revision_version: 3,
    },
    expected_revision_id: 'revision-from-read',
    expected_revision_version: 3,
  });
  assert.equal(result.error, undefined);
});

test('AI generation contract accepts optimistic revision metadata', () => {
  const result = generateStorefrontDraftSchema.validate({
    template_key: 'lawyer-investor',
    expected_revision_id: 'revision-from-read',
    expected_revision_version: 3,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.value.expected_revision_version, 3);
});

test('storefront content allows safe navigation targets but keeps media URLs absolute', () => {
  const safeNavigation = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{
        id: 'footer',
        type: 'footer',
        data: {
          content: {
            items: [
              { label: 'Practice areas', url: '#services' },
              { label: 'Contact', href: '/contact?source=storefront#inquiry' },
            ],
          },
        },
      }],
    },
  });
  assert.equal(safeNavigation.error, undefined);

  for (const unsafeUrl of ['javascript:alert(1)', 'data:text/html,bad', '//evil.example/path']) {
    const { error } = saveStorefrontDraftSchema.validate({
      draft: {
        blocks: [{
          id: 'footer',
          type: 'footer',
          data: { content: { url: unsafeUrl } },
        }],
      },
    });
    assert.ok(error, `${unsafeUrl} should be rejected`);
  }

  {
    const { error } = saveStorefrontDraftSchema.validate({
      draft: {
        blocks: [{
          id: 'hero',
          type: 'hero',
          data: { content: { image_url: '#portrait' } },
        }],
      },
    });
    assert.ok(error, '#portrait should not be accepted as an image URL');
  }

  {
    const { error, value } = saveStorefrontDraftSchema.validate({
      draft: {
        blocks: [{
          id: 'hero',
          type: 'hero',
          data: { content: { image_url: '/images/portrait.jpg', hero_image: '/images/storefront-templates/agent-atelier-cover.jpg', tour_url: '#' } },
        }],
      },
    });
    assert.equal(error, undefined);
    assert.equal(value.draft.blocks[0].data.content.image_url, '/images/portrait.jpg');
    assert.equal(value.draft.blocks[0].data.content.hero_image, '/images/storefront-templates/agent-atelier-cover.jpg');
    assert.equal(value.draft.blocks[0].data.content.tour_url, '');
  }
});

test('storefront draft validation accepts element editing metadata', () => {
  const { error, value } = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{
        id: 'services',
        type: 'services',
        data: {
          content: {
            items: [{ id: 'item-service-1', title: 'Strategy', description: 'A focused plan.' }],
          },
          layout: { hiddenFields: ['content.body'] },
        },
      }],
    },
  });

  assert.equal(error, undefined);
  assert.equal(value.draft.blocks[0].data.content.items[0].id, 'item-service-1');
  assert.deepEqual(value.draft.blocks[0].data.layout.hiddenFields, ['content.body']);
});

test('storefront draft validation keeps html auto-field removals', () => {
  const { error, value } = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{
        id: 'hero',
        type: 'hero',
        data: {
          content: {
            html_copy_all_sunlit_hero_label_3: 'From $1.2M',
          },
          layout: {
            hiddenFields: [
              'content.html_copy_all_sunlit-hero_label_3',
              'content.items::service-1',
            ],
          },
        },
      }],
    },
  });

  assert.equal(error, undefined);
  assert.deepEqual(value.draft.blocks[0].data.layout.hiddenFields, [
    'content.html_copy_all_sunlit-hero_label_3',
    'content.items::service-1',
  ]);
});

test('storefront draft validation accepts navigator names and visibility', () => {
  const { error, value } = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{
        id: 'hero',
        type: 'hero',
        data: {
          content: { heading: 'Know your payment' },
          layout: {
            navigator: {
              labels: { 'content.heading': 'Hero title' },
              hidden: ['content.heading'],
              devices: { 'content.heading': ['mobile'] },
            },
          },
        },
      }],
    },
  });

  assert.equal(error, undefined);
  assert.equal(value.draft.blocks[0].data.layout.navigator.labels['content.heading'], 'Hero title');
  assert.deepEqual(value.draft.blocks[0].data.layout.navigator.hidden, ['content.heading']);
  assert.deepEqual(value.draft.blocks[0].data.layout.navigator.devices['content.heading'], ['mobile']);
});

test('storefront draft validation accepts page background in brand kit', () => {
  const { error, value } = saveStorefrontDraftSchema.validate({
    draft: {
      brandKit: {
        primary_color: '#0f766e',
        page_background: '#f1f5f9',
      },
    },
  });

  assert.equal(error, undefined);
  assert.equal(value.draft.brandKit.page_background, '#f1f5f9');
});

test('storefront draft validation preserves all editable brand settings', () => {
  const { error, value } = saveStorefrontDraftSchema.validate({
    draft: {
      brandKit: {
        logo_dark_url: 'https://cdn.example.com/logo-dark.svg',
        image_style: 'editorial',
        essentials: { service_area: 'Lahore' },
      },
    },
  });

  assert.equal(error, undefined);
  assert.equal(value.draft.brandKit.logo_dark_url, 'https://cdn.example.com/logo-dark.svg');
  assert.equal(value.draft.brandKit.image_style, 'editorial');
  assert.equal(value.draft.brandKit.essentials.service_area, 'Lahore');
});

test('template draft collection preserves legacy and per-template revisions', () => {
  const legacy = createDraftRevision({
    template: { id: 'agent-neighborhood' },
    blocks: [{ id: 'hero-classic', type: 'hero', data: {} }],
  });
  const investor = createDraftRevision({
    template: { id: 'agent-newcomer' },
    blocks: [{ id: 'hero-investor', type: 'hero', data: {} }],
  });
  const newerClassic = createDraftRevision({
    template: { id: 'agent-neighborhood' },
    blocks: [{ id: 'hero-classic-new', type: 'hero', data: {} }],
  });

  const drafts = storefrontDrafts({ draft: legacy, drafts: [investor, newerClassic] });
  const serialized = serializeStorefrontDrafts({ draft: legacy, drafts: [investor, newerClassic] });

  assert.equal(drafts.length, 2);
  assert.equal(drafts.find((draft) => draft.template.id === 'agent-neighborhood').blocks[0].id, 'hero-classic-new');
  assert.deepEqual(serialized.map((draft) => draft.template.id).sort(), ['agent-neighborhood', 'agent-newcomer']);
});

test('active storefront draft resolves the selected per-template revision before legacy draft', () => {
  const classic = createDraftRevision({
    template: { id: 'agent-neighborhood' },
    blocks: [{ id: 'classic-hero', type: 'hero' }],
  });
  const community = createDraftRevision({
    template: { id: 'agent-neighborhood' },
    blocks: [{ id: 'community-hero', type: 'hero' }],
  });

  const active = activeStorefrontDraft({
    draft: classic,
    drafts: [classic, community],
    active_template_id: 'agent-neighborhood',
  });

  assert.equal(active.template.id, 'agent-neighborhood');
  assert.equal(active.blocks[0].id, 'community-hero');
});

test('storefront draft validation allows repeated block types but rejects duplicate or unsafe IDs', () => {
  const repeatedType = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [
        { id: 'services-primary', type: 'services' },
        { id: 'services-copy', type: 'services' },
      ],
    },
  });
  assert.equal(repeatedType.error, undefined);

  const duplicate = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [
        { id: 'hero', type: 'hero' },
        { id: 'hero', type: 'services' },
      ],
    },
  });
  assert.ok(duplicate.error);

  const unsafeId = saveStorefrontDraftSchema.validate({
    draft: { blocks: [{ id: 'hero<script>', type: 'hero' }] },
  });
  assert.ok(unsafeId.error);

  const unknownBrandKit = saveStorefrontDraftSchema.validate({
    draft: { brandKit: { primary_color: '#112233', unexpected: 'value' } },
  });
  assert.ok(unknownBrandKit.error);
});

test('storefront draft validation accepts safe local brand image paths', () => {
  const valid = saveStorefrontDraftSchema.validate({
    draft: {
      brandKit: {
        cover_url: '/images/storefronts/spotlight/sumolo-hero.png',
        profile_photo_url: '/storefront/templates/agent/grove/nadia-portrait.jpg?v=2',
      },
    },
  });
  assert.equal(valid.error, undefined);

  const invalid = saveStorefrontDraftSchema.validate({
    draft: { brandKit: { cover_url: '//outside.example/image.jpg' } },
  });
  assert.ok(invalid.error);
});

test('agent default AI draft uses role block set and preserves the full brand kit', () => {
  assert.equal(generateStorefrontDraftSchema.validate({
    template_key: 'agent-newcomer',
    brand_kit: {
      secondary_color: '#334155',
      font_family: 'Manrope',
    },
  }).error, undefined);

  const blocks = generateDefaultStorefrontBlocks('agent', 'agent-newcomer', {
    headline: 'Welcome to your first market',
    tagline: 'Calm guidance for newcomers',
    about: 'A newcomer-focused agent.',
    services: [{ title: 'Orientation', description: 'Learn the market.', cta_text: 'Learn More' }],
  });
  const revision = createGeneratedDraftRevision({
    template_key: 'agent-newcomer',
    storefront_blocks: blocks,
    brand_kit: {
      logo_dark_url: 'https://cdn.example.com/dark.svg',
      cover_url: 'https://cdn.example.com/cover.jpg',
      page_background: '#f8f7fc',
      font: 'Manrope',
      button_shape: 'pill',
      essentials: { service_area: 'Downtown' },
      show_chatbot: false,
    },
  }, {
    profile_photo_url: 'https://cdn.example.com/profile.jpg',
    primary_color: '#17152b',
  });

  assert.equal(revision.blocks.length, 9);
  assert.deepEqual(revision.blocks.map((block) => block.type), [
    'hero', 'expertise', 'role-details', 'about', 'properties', 'testimonials', 'services', 'guidance', 'cta',
  ]);
  assert.equal(revision.brandKit.profile_photo_url, 'https://cdn.example.com/profile.jpg');
  assert.equal(revision.brandKit.logo_dark_url, 'https://cdn.example.com/dark.svg');
  assert.equal(revision.brandKit.cover_url, 'https://cdn.example.com/cover.jpg');
  assert.equal(revision.brandKit.page_background, '#f8f7fc');
  assert.equal(revision.brandKit.font_family, 'Manrope');
  assert.equal(revision.brandKit.show_chatbot, false);
  assert.equal(
    validateStorefrontDraftForRole({
      blocks: revision.blocks,
      brandKit: revision.brandKit,
      template: revision.template,
    }, 'agent').error,
    undefined,
  );
});

test('lawyer classic AI blocks use canonical order and legal-specific copy metadata', () => {
  const blocks = generateDefaultStorefrontBlocks('lawyer', 'lawyer-classic', {
    headline: 'Clear counsel for your closing',
    tagline: 'Review contracts, title, and closing requirements with confidence.',
    about: 'Focused real estate legal guidance for buyers and sellers.',
  });

  assert.deepEqual(blocks.map((block) => block.type), [
    'hero',
    'about',
    'who-we-help',
    'expertise',
    'practice-areas',
    'document-checklist',
    'fee-guidance',
    'role-details',
    'consultation-options',
    'testimonials',
    'credentials',
    'guidance',
    'faq',
    'cta',
    'footer',
  ]);
  assert.equal(blocks.length, 15);
  assert.equal(blocks[0].content.eyebrow, 'Property law · Closing counsel');
  assert.equal(blocks[0].content.lawyer_classic_design_version, 2);
  assert.notEqual(blocks[0].content.eyebrow, 'Community expert');
  assert.equal(blocks[1].content.eyebrow, 'About the practice');
  assert.equal(blocks[1].content.body, 'Focused real estate legal guidance for buyers and sellers.');
  assert.equal(new Set(blocks.map((block) => block.type)).size, blocks.length);
  assert.deepEqual(
    blocks.find((block) => block.type === 'testimonials').content,
    {},
    'AI generation must not invent client testimonials',
  );
  assert.deepEqual(
    blocks.find((block) => block.type === 'credentials').content,
    {},
    'AI generation must not invent legal credentials',
  );
});

test('AI revision merge preserves existing order, layout, style, and ungenerated content', () => {
  const generatedBlocks = generateDefaultStorefrontBlocks('lawyer', 'lawyer-classic', {
    headline: 'Fresh legal headline',
    tagline: 'Fresh legal summary',
    about: 'Fresh practice overview',
  });
  const revision = createGeneratedDraftRevision(
    {
      template_key: 'lawyer-classic',
      storefront_blocks: generatedBlocks,
      brand_kit: {},
    },
    {},
    new Date('2026-08-19T00:00:00.000Z'),
    [
      {
        id: 'custom-about',
        type: 'about',
        data: {
          content: { heading: 'Old heading', custom_note: 'Keep this field' },
          layout: { alignment: 'right', padding: 'small' },
          style: { background: '#112233', textColor: '#ffffff' },
        },
      },
      {
        id: 'custom-hero',
        type: 'hero',
        data: {
          enabled: false,
          content: { heading: 'Old hero', custom_badge: 'Keep this badge' },
          layout: { alignment: 'left', width: 'narrow' },
          style: { radius: 'large', shadow: 'medium' },
        },
      },
    ],
  );

  assert.deepEqual(revision.blocks.slice(0, 2).map((block) => block.id), ['custom-about', 'custom-hero']);
  assert.deepEqual(revision.blocks[0].data.layout, { alignment: 'right', padding: 'small' });
  assert.deepEqual(revision.blocks[0].data.style, { background: '#112233', textColor: '#ffffff' });
  assert.equal(revision.blocks[0].data.content.body, 'Fresh practice overview');
  assert.equal(revision.blocks[0].data.content.custom_note, 'Keep this field');
  assert.equal(revision.blocks[1].data.enabled, false);
  assert.deepEqual(revision.blocks[1].data.layout, { alignment: 'left', width: 'narrow' });
  assert.deepEqual(revision.blocks[1].data.style, { radius: 'large', shadow: 'medium' });
  assert.equal(revision.blocks[1].data.content.heading, 'Fresh legal headline');
  assert.equal(revision.blocks[1].data.content.custom_badge, 'Keep this badge');
  assert.equal(revision.blocks.length, 2);
  assert.equal(revision.blocks.some((block) => block.type === 'footer'), false);
});

test('owner preview serializers expose public feedback and community profile inputs', () => {
  const profile = {
    testimonials: [{ client_name: 'Older', rating: 4, text: 'Great', date: '2026-01-01' }],
    feedback_submissions: [{
      _id: 'feedback-1',
      client_name: 'Recent',
      rating: 5,
      text: 'Excellent',
      submitted_at: '2026-02-01',
    }],
  };
  const summary = toProfessionalProfileSummary({
    calendly_link: 'https://calendly.com/example',
    service_area_primary_zones: ['Downtown'],
    service_area_secondary_zones: ['West End'],
    service_area_cities: ['Toronto'],
    service_area_regions: ['GTA'],
    languages_spoken: ['english', 'urdu'],
    core_specialization_tags: ['relocation'],
  });

  assert.equal(serializeProfileFeedback(profile)[0].rating, 5);
  assert.equal(mergeProfileTestimonials(profile)[0].client_name, 'Recent');
  assert.equal(summary.calendly_link, 'https://calendly.com/example');
  assert.deepEqual(summary.service_area_primary_zones, ['Downtown']);
  assert.deepEqual(summary.languages_spoken, ['english', 'urdu']);
  assert.deepEqual(summary.core_specialization_tags, ['relocation']);
});

test('mortgage broker classic AI blocks use the focused lead template policy', () => {
  const blocks = generateDefaultStorefrontBlocks('mortgage_broker', 'mortgage_broker-classic', {
    headline: 'Mortgage options for your next move',
    tagline: 'Clear financing guidance.',
    about: 'A focused mortgage advisory practice.',
    services: [{ title: 'Purchase financing', description: 'Compare suitable options.' }],
  });

  assert.deepEqual(blocks.map((block) => block.type), [
    'hero',
    'about',
    'practice-snapshot',
    'mortgage-programs',
    'services',
    'guidance',
    'role-details',
    'broker-compensation',
    'faq',
    'cta',
    'footer',
  ]);
  assert.equal(blocks[0].content.broker_design_version, 17);
});

test('mortgage broker renewal AI blocks match the free template allowlist', () => {
  const blocks = generateDefaultStorefrontBlocks('mortgage_broker', 'mortgage_broker-renewal', {
    headline: 'Renew with clarity',
    tagline: 'Rate options without the runaround.',
    about: 'A renewal-focused mortgage practice.',
    services: [{ title: 'Renewal review', description: 'Compare terms before your maturity date.' }],
  });

  assert.deepEqual(blocks.map((block) => block.type), [
    'hero',
    'practice-snapshot',
    'mortgage-programs',
    'services',
    'about',
    'guidance',
    'testimonials',
    'faq',
    'cta',
    'footer',
  ]);

  const revision = createGeneratedDraftRevision({
    template_key: 'mortgage_broker-renewal',
    storefront_blocks: blocks,
    brand_kit: {},
  }, {});

  assert.equal(
    validateStorefrontDraftForRole({
      blocks: revision.blocks,
      brandKit: revision.brandKit,
      template: revision.template,
    }, 'mortgage_broker').error,
    undefined,
  );
});

test('storefront block types are constrained by professional role', () => {
  assert.deepEqual(
    allowedStorefrontBlockTypes('mortgage_broker'),
    [
      'hero', 'expertise', 'role-details', 'about', 'testimonials', 'services', 'guidance', 'cta', 'footer',
      'mortgage-calculator', 'mortgage-programs', 'mortgage-rates', 'lender-network', 'broker-compensation',
      'alternative-lending', 'credentials', 'practice-snapshot', 'faq',
    ],
  );

  const brokerDraft = validateStorefrontDraftForRole({
    blocks: [
      { id: 'calculator', type: 'mortgage-calculator', data: { content: {} } },
      { id: 'credentials', type: 'credentials', data: { content: {} } },
      { id: 'snapshot', type: 'practice-snapshot', data: { content: {} } },
      { id: 'faq', type: 'faq', data: { content: { faqs: [] } } },
    ],
  }, 'mortgage_broker');
  assert.equal(brokerDraft.error, undefined);

  assert.deepEqual(
    allowedStorefrontBlockTypes('agent', 'agent-brickline'),
    [
      'hero', 'featured-listings', 'role-details', 'services', 'about', 'expertise',
      'guidance', 'mortgage-calculator', 'credentials', 'faq',
      'testimonials', 'cta', 'footer',
    ],
  );
  const bricklineDraft = validateStorefrontDraftForRole({
    template: { id: 'agent-brickline' },
    blocks: [
      { id: 'calculator', type: 'mortgage-calculator', data: { content: {} } },
      { id: 'advisors', type: 'credentials', data: { content: { items: [] } } },
      { id: 'journal', type: 'ui-element', data: { content: { items: [] } } },
      { id: 'faq', type: 'faq', data: { content: { faqs: [] } } },
    ],
  }, 'agent');
  assert.equal(bricklineDraft.error, undefined);

  assert.deepEqual(
    allowedStorefrontBlockTypes('agent', 'agent-halcyon'),
    [
      'hero', 'featured-listings', 'mortgage-calculator', 'seller-performance',
      'services', 'expertise', 'guidance', 'credentials', 'testimonials', 'cta', 'footer',
    ],
  );
  const halcyonDraft = validateStorefrontDraftForRole({
    template: { id: 'agent-halcyon' },
    blocks: [
      { id: 'portfolio', type: 'featured-listings', data: { content: { preview_properties: [] } } },
      { id: 'ledger', type: 'seller-performance', data: { content: { items: [] } } },
      { id: 'advisors', type: 'credentials', data: { content: { items: [] } } },
    ],
  }, 'agent');
  assert.equal(halcyonDraft.error, undefined);

  assert.deepEqual(
    allowedStorefrontBlockTypes('mortgage_broker', 'mortgage_broker-classic'),
    [
      'hero', 'about', 'practice-snapshot', 'mortgage-programs', 'services', 'guidance',
      'role-details', 'broker-compensation', 'faq', 'cta', 'footer',
    ],
  );
  const classicBrokerUsingRemovedLayer = validateStorefrontDraftForRole({
    template: { id: 'mortgage_broker-classic' },
    blocks: [{ id: 'rates', type: 'mortgage-rates', data: { content: {} } }],
  }, 'mortgage_broker');
  assert.match(classicBrokerUsingRemovedLayer.error.message, /Unsupported storefront block type/);

  const firstHomeLawyerDraft = validateStorefrontDraftForRole({
    template: { id: 'lawyer-first-home-closing' },
    blocks: [
      { id: 'hero', type: 'hero', data: { content: {} } },
      { id: 'snapshot', type: 'practice-snapshot', data: { content: {} } },
      { id: 'scope', type: 'engagement-scope', data: { content: {} } },
      { id: 'logistics', type: 'practice-logistics', data: { content: {} } },
      { id: 'footer', type: 'footer', data: { content: {} } },
    ],
  }, 'lawyer');
  assert.equal(firstHomeLawyerDraft.error, undefined);

  const classicLawyerUsingFirstHomeBlocks = validateStorefrontDraftForRole({
    template: { id: 'lawyer-classic' },
    blocks: [{ id: 'scope', type: 'engagement-scope', data: { content: {} } }],
  }, 'lawyer');
  assert.match(classicLawyerUsingFirstHomeBlocks.error.message, /Unsupported storefront block type/);

  const classicLawyerUsingSnapshot = validateStorefrontDraftForRole({
    template: { id: 'lawyer-classic' },
    blocks: [{ id: 'snapshot', type: 'practice-snapshot', data: { content: {} } }],
  }, 'lawyer');
  assert.match(classicLawyerUsingSnapshot.error.message, /Unsupported storefront block type/);

  const commercialLawyerDraft = validateStorefrontDraftForRole({
    template: { id: 'lawyer-commercial' },
    blocks: [
      { id: 'hero', type: 'hero', data: { content: {} } },
      { id: 'snapshot', type: 'practice-snapshot', data: { content: {} } },
      { id: 'services', type: 'services', data: { content: {} } },
      { id: 'footer', type: 'footer', data: { content: {} } },
    ],
  }, 'lawyer');
  assert.equal(commercialLawyerDraft.error, undefined);

  const agentOnlyBlock = validateStorefrontDraftForRole({
    blocks: [{ id: 'properties', type: 'properties', data: { content: {} } }],
  }, 'lawyer');
  assert.match(agentOnlyBlock.error.message, /Unsupported storefront block type/);

  const removedValuationBlock = validateStorefrontDraftForRole({
    blocks: [{ id: 'valuation', type: 'home-valuation', data: { content: {} } }],
  }, 'agent');
  assert.match(removedValuationBlock.error.message, /Unsupported storefront block type/);

  const removedClosingEstimator = validateStorefrontDraftForRole({
    blocks: [{ id: 'closing-estimator', type: 'closing-cost-estimator', data: { content: {} } }],
  }, 'lawyer');
  assert.match(removedClosingEstimator.error.message, /Unsupported storefront block type/);

  const sharedProofBlocks = [
    { id: 'performance', type: 'seller-performance', data: { content: {} } },
    { id: 'sold-results', type: 'seller-sold-results', data: { content: {} } },
    { id: 'case-study', type: 'seller-case-study', data: { content: {} } },
    { id: 'seller-credentials', type: 'seller-credentials', data: { content: {} } },
  ];
  [
    'agent-first-home',
    'agent-newcomer',
  ].forEach((templateId) => {
    const sellerProofDraft = validateStorefrontDraftForRole({
      template: { id: templateId },
      blocks: sharedProofBlocks,
    }, 'agent');
    assert.equal(sellerProofDraft.error, undefined, `${templateId} should accept shared proof blocks`);
  });

  [
    { templateId: 'agent-neighborhood', role: 'agent' },
    { templateId: 'agent-commercial', role: 'mortgage_broker' },
    { templateId: 'agent-premium-estate', role: 'lawyer' },
  ].forEach(({ templateId, role }) => {
    const sellerProofDraft = validateStorefrontDraftForRole({
      template: { id: templateId },
      blocks: sharedProofBlocks,
    }, role);
    assert.match(
      sellerProofDraft.error.message,
      /Unsupported storefront block type/,
      `${role} using ${templateId} should reject shared proof blocks`,
    );
  });
});

test('First Home drafts allow custom order and repeated section types', () => {
  const validate = (blocks) => validateStorefrontDraftForRole({
    template: { id: 'lawyer-first-home-closing' },
    blocks,
  }, 'lawyer');

  const result = validate([
    { id: 'footer', type: 'footer', data: {} },
    { id: 'about-1', type: 'about', data: {} },
    { id: 'hero', type: 'hero', data: {} },
    { id: 'about-2', type: 'about', data: {} },
  ]);
  assert.equal(result.error, undefined);
});

test('lawyer investor AI blocks use the ten-layer policy without testimonials', () => {
  const blocks = generateDefaultStorefrontBlocks('lawyer', 'lawyer-investor', {
    headline: 'Counsel for active property investors',
    tagline: 'Structured legal support for repeat transactions.',
    about: 'An investor-focused real estate legal practice.',
    services: [
      { title: 'Acquisitions', description: 'Review the next purchase.', cta_text: 'Start intake' },
    ],
  });

  assert.deepEqual(blocks.map((block) => block.type), [
    'hero',
    'about',
    'practice-snapshot',
    'services',
    'role-details',
    'practice-areas',
    'guidance',
    'credentials',
    'cta',
    'footer',
  ]);
  assert.equal(blocks.some((block) => block.type === 'testimonials'), false);
  assert.equal(blocks[0].content.eyebrow, 'Investor transaction counsel');
  assert.equal(blocks[3].content.items[0].title, 'Acquisitions');
});

test('lawyer investor drafts reject testimonials but allow custom section order', () => {
  const valid = validateStorefrontDraftForRole({
    template: { id: 'lawyer-investor' },
    blocks: [
      { id: 'footer', type: 'footer', data: {} },
      { id: 'hero', type: 'hero', data: {} },
      { id: 'about', type: 'about', data: {} },
    ],
  }, 'lawyer');
  assert.equal(valid.error, undefined);

  const invalid = validateStorefrontDraftForRole({
    template: { id: 'lawyer-investor' },
    blocks: [
      { id: 'hero', type: 'hero', data: {} },
      { id: 'reviews', type: 'testimonials', data: {} },
    ],
  }, 'lawyer');
  assert.match(invalid.error.message, /Unsupported storefront block type/);
});

test('storefront draft validation accepts transparent section backgrounds as empty', () => {
  const { error, value } = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{
        id: 'about',
        type: 'about',
        data: {
          style: { background: 'transparent', textColor: '' },
        },
      }],
    },
  });

  assert.equal(error, undefined);
  assert.equal(value.draft.blocks[0].data.style.background, '');
});

test('storefront content normalizes short hex, alpha hex, and CSS-var color fallbacks', () => {
  const { error, value } = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{
        id: 'listings',
        type: 'featured-listings',
        data: {
          content: {
            card_background: '#fff',
            card_text_color: '#11223344',
            panel_background: 'var(--storefront-surface, #FFFDF9)',
          },
        },
      }],
    },
  });

  assert.equal(error, undefined);
  assert.equal(value.draft.blocks[0].data.content.card_background, '#ffffff');
  assert.equal(value.draft.blocks[0].data.content.card_text_color, '#112233');
  assert.equal(value.draft.blocks[0].data.content.panel_background, '#FFFDF9');
});

test('storefront content rejects truly invalid colors with the field name', () => {
  const { error } = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{
        id: 'listings',
        type: 'featured-listings',
        data: {
          content: {
            card_background: 'not-a-color',
          },
        },
      }],
    },
  });

  assert.match(String(error?.message || ''), /"card_background" contains an invalid color/);
});

test('storefront content allows richer hero fields used by newer templates', () => {
  const content = {
    eyebrow: 'Practice',
    heading: 'A clear next step',
    body: 'Support line',
    subheading: '',
    cta_label: 'Primary',
    primary_cta_label: 'Primary',
    secondary_cta_label: 'Secondary',
    join_label: 'Join Nesti',
    helper_text: '',
    badge: '',
    media: '',
    image_url: 'https://cdn.example.com/hero.jpg',
    show_header_links: true,
    show_header_profile: false,
    classic_cover_layout_version: 2,
    broker_first_home_design_version: 13,
    investor_design_version: 12,
    newcomer_design_version: 1,
    commercial_design_version: 1,
    metrics_layout_version: 2,
    sold_card_layout_version: 2,
    seller_about_layout_version: 2,
    trust_points: [{ label: 'Local', value: '12 yrs' }],
    pathways: [{ id: 'buy', label: 'Buy', href: '#buy' }],
    slides: [{
      id: 'slide-1',
      eyebrow: 'Start',
      heading: 'Slide',
      body: 'Copy',
      image_url: '',
      image_position_x: 50,
      image_position_y: 50,
      image_zoom: 1,
      image_fit: 'cover',
      image_position: { x: 50, y: 50, zoom: 1 },
    }],
    primary_cta_href: '#contact',
    secondary_cta_href: '#about',
    cta_href: '#contact',
    hero_name: 'Advisor',
    phone_label: '',
    quick_links: [],
    disclaimer: '',
    resource_label: '',
  };
  assert.ok(Object.keys(content).length > 30);
  assert.ok(Object.keys(content).length <= 60);

  const accepted = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{ id: 'hero-1', type: 'hero', data: { enabled: true, content, layout: {}, style: {} } }],
      template: { id: 'mortgage_broker-first-home' },
    },
  });
  assert.equal(accepted.error, undefined);

  const tooMany = {};
  for (let index = 0; index < 501; index += 1) tooMany[`field_${index}`] = 'x';
  const rejected = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{ id: 'hero-1', type: 'hero', data: { enabled: true, content: tooMany, layout: {}, style: {} } }],
      template: { id: 'agent-neighborhood' },
    },
  });
  assert.ok(rejected.error);
  assert.match(String(rejected.error.message), /too many fields/);
});

test('storefront data rejects unsafe content and malformed layout or style', () => {
  const invalidUrl = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{ id: 'hero', type: 'hero', data: { content: { image_url: 'javascript:alert(1)' } } }],
    },
  });
  assert.ok(invalidUrl.error);

  const invalidStyle = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{
        id: 'hero',
        type: 'hero',
        data: {
          content: { body: 'x'.repeat(2001) },
          layout: { alignment: 'diagonal' },
          style: { textColor: 'red' },
        },
      }],
    },
  });
  assert.ok(invalidStyle.error);

  const invalidNestedBackground = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{
        id: 'services',
        type: 'services',
        data: { content: { items: [{ title: 'Card', background: 'url(https://tracker.invalid/pixel)' }] } },
      }],
    },
  });
  assert.ok(invalidNestedBackground.error);

  const invalidFooterTarget = saveStorefrontDraftSchema.validate({
    draft: {
      blocks: [{
        id: 'footer',
        type: 'footer',
        data: { content: { items: [{ label: 'Unsafe', target: 'javascript:alert(1)' }] } },
      }],
    },
  });
  assert.ok(invalidFooterTarget.error);

  const safeFooterTargets = ['#about', '/contact', 'https://example.com', 'mailto:hello@example.com', 'tel:+15551234567'];
  safeFooterTargets.forEach((target) => {
    const result = saveStorefrontDraftSchema.validate({
      draft: {
        blocks: [{
          id: 'footer',
          type: 'footer',
          data: { content: { items: [{ label: 'Safe', target }] } },
        }],
      },
    });
    assert.equal(result.error, undefined, `${target} should be accepted`);
  });
});

test('publishing snapshots a draft and public serialization exposes no draft', () => {
  const draft = createDraftRevision({
    blocks: [{ id: 'hero', type: 'hero', data: { title: 'Before publish' } }],
    brandKit: { primary_color: '#112233' },
    template: { id: 'modern' },
  }, new Date('2026-01-01T00:00:00.000Z'));
  const published = createPublishedRevision(draft, new Date('2026-01-02T00:00:00.000Z'));

  draft.blocks[0].data.title = 'Unpublished edit';
  const publicStorefront = serializePublishedStorefront({ draft, published });

  assert.equal(publicStorefront.blocks[0].data.title, 'Before publish');
  assert.equal(publicStorefront.published_at, '2026-01-02T00:00:00.000Z');
  assert.equal('draft' in publicStorefront, false);
});

test('revision metadata increments and publish preserves exact draft SEO identity', () => {
  const first = createDraftRevision({
    blocks: [{ id: 'hero', type: 'hero', data: {} }],
    template: { id: 'modern' },
    seo_meta: { title: 'Draft SEO', description: 'Not live yet', keywords: ['law'] },
  }, new Date('2026-01-01T00:00:00.000Z'));
  const second = createDraftRevision({
    blocks: first.blocks,
    template: first.template,
    seo_meta: { title: 'Revised SEO' },
  }, new Date('2026-01-02T00:00:00.000Z'), { previousRevision: first });
  const published = createPublishedRevision(second, new Date('2026-01-03T00:00:00.000Z'));

  assert.notEqual(first.revision_id, second.revision_id);
  assert.equal(first.revision_version, 1);
  assert.equal(second.revision_version, 2);
  assert.equal(published.revision_id, second.revision_id);
  assert.equal(published.revision_version, second.revision_version);
  assert.equal(published.seo_meta.title, 'Revised SEO');
});

test('public storefront strictly whitelists essentials while owner revisions retain context', () => {
  const draft = createDraftRevision({
    blocks: [],
    template: { id: 'modern' },
    brandKit: {
      essentials: {
        service_area: 'Toronto',
        languages_spoken: ['english'],
        calendly_link: 'https://calendly.com/example',
        investor_theme_preset: 'midnight-gold',
        investor_color_mode: 'dark',
        investor_gradients: false,
        investor_animations: true,
        investor_visuals: {
          gradient_angle: 220,
          gradient_intensity: 44,
          spacing: 'airy',
          content_width: 'wide',
          card_radius: 'soft',
          shadow: 'large',
          private_setting: 'confidential',
        },
        aurora_theme_preset: 'midnight-gold',
        aurora_color_mode: 'dark',
        aurora_gradients: false,
        aurora_animations: true,
        aurora_visuals: {
          gradient_angle: 220,
          gradient_intensity: 48,
          spacing: 'spacious',
          content_width: 'wide',
          card_radius: 'soft',
          card_style: 'glass',
          divider_style: 'angled',
          button_style: 'outline',
          button_size: 'large',
          private_setting: 'confidential',
        },
        private_onboarding_answer: 'confidential',
        ai_context: { customer_segment: 'private' },
      },
    },
  });
  const published = createPublishedRevision(draft);
  const owner = serializeStorefrontRevision(draft);
  const publicStorefront = serializePublishedStorefront({ published });

  assert.equal(owner.brandKit.essentials.private_onboarding_answer, 'confidential');
  assert.deepEqual(publicStorefront.brandKit.essentials, {
    calendly_link: 'https://calendly.com/example',
    investor_theme_preset: 'midnight-gold',
    investor_color_mode: 'dark',
    investor_gradients: false,
    investor_animations: true,
    investor_visuals: {
      gradient_angle: 220,
      gradient_intensity: 44,
      spacing: 'airy',
      content_width: 'wide',
      card_radius: 'soft',
      shadow: 'large',
    },
    aurora_theme_preset: 'midnight-gold',
    aurora_color_mode: 'dark',
    aurora_gradients: false,
    aurora_animations: true,
    aurora_visuals: {
      gradient_angle: 220,
      gradient_intensity: 48,
      spacing: 'spacious',
      content_width: 'wide',
      card_radius: 'soft',
      card_style: 'glass',
      divider_style: 'angled',
      button_style: 'outline',
      button_size: 'large',
    },
    languages_spoken: ['english'],
    service_area: 'Toronto',
  });
});

test('public investor theme settings reject invalid and unknown values', () => {
  const draft = createDraftRevision({
    blocks: [],
    brandKit: {
      essentials: {
        investor_theme_preset: 'unknown-preset',
        investor_color_mode: 'sepia',
        investor_gradients: 'false',
        investor_animations: 1,
        investor_visuals: {
          gradient_angle: 361,
          gradient_intensity: 61,
          shadow: 'glow',
          private_setting: 'confidential',
        },
        aurora_theme_preset: 'unknown-preset',
        aurora_color_mode: 'sepia',
        aurora_gradients: 'false',
        aurora_animations: 1,
        aurora_visuals: {
          gradient_angle: 361,
          gradient_intensity: 61,
          card_style: 'neon',
          private_setting: 'confidential',
        },
      },
    },
  });
  const publicStorefront = serializePublishedStorefront({
    published: createPublishedRevision(draft),
  });

  assert.deepEqual(publicStorefront.brandKit.essentials, {});
});

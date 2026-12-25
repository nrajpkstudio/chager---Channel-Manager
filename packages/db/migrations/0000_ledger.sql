CREATE TABLE "audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"detail" jsonb
);
--> statement-breakpoint
CREATE TABLE "channel_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"provider_code" text NOT NULL,
	"channel_code" text NOT NULL,
	"encrypted_credentials" jsonb NOT NULL,
	"kms_key_id" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_error" text,
	CONSTRAINT "channel_connections_organization_id_channel_code_unique" UNIQUE("organization_id","channel_code")
);
--> statement-breakpoint
CREATE TABLE "webhook_inbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"provider_code" text NOT NULL,
	"event_type" text NOT NULL,
	"external_event_id" text NOT NULL,
	"headers" jsonb NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'received' NOT NULL,
	"error_message" text,
	"processed_at" timestamp with time zone,
	CONSTRAINT "webhook_inbox_organization_id_provider_code_external_event_id_unique" UNIQUE("organization_id","provider_code","external_event_id")
);
--> statement-breakpoint
CREATE TABLE "sync_audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"channel_connection_id" uuid,
	"direction" text NOT NULL,
	"request_payload" jsonb,
	"response_payload" jsonb,
	"http_status" integer,
	"latency_ms" integer
);
--> statement-breakpoint
CREATE TABLE "channel_mappings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"channel_connection_id" uuid NOT NULL,
	"unit_type_id" uuid NOT NULL,
	"rate_plan_id" uuid NOT NULL,
	"external_property_id" text NOT NULL,
	"external_room_id" text NOT NULL,
	"external_rate_id" text NOT NULL,
	"markup_percentage" numeric(12, 2) DEFAULT '0' NOT NULL,
	"fixed_fee_addition" numeric(12, 2) DEFAULT '0' NOT NULL,
	"sync_enabled" boolean DEFAULT true,
	CONSTRAINT "channel_mappings_channel_connection_id_unit_type_id_rate_plan_id_unique" UNIQUE("channel_connection_id","unit_type_id","rate_plan_id")
);
--> statement-breakpoint
CREATE TABLE "organization_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"user_id" text NOT NULL,
	"role" text NOT NULL,
	CONSTRAINT "organization_members_organization_id_user_id_unique" UNIQUE("organization_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reservation_id" uuid NOT NULL,
	"thread_id" text NOT NULL,
	"message_id" text NOT NULL,
	"body" text NOT NULL,
	"sender" text NOT NULL,
	"attachment" text,
	"scheduled_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	CONSTRAINT "messages_organization_id_message_id_unique" UNIQUE("organization_id","message_id")
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"stripe_customer_id" text,
	"billing_status" text DEFAULT 'trialing' NOT NULL,
	"default_currency" text DEFAULT 'USD' NOT NULL,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"tax_percentage" numeric(12, 2) DEFAULT '0' NOT NULL,
	"tourism_fee" numeric(12, 2) DEFAULT '0' NOT NULL,
	CONSTRAINT "organizations_slug_unique" UNIQUE("slug"),
	CONSTRAINT "organizations_stripe_customer_id_unique" UNIQUE("stripe_customer_id")
);
--> statement-breakpoint
CREATE TABLE "ari_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"unit_type_id" uuid NOT NULL,
	"rate_plan_id" uuid,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"processed_at" timestamp with time zone,
	"job_id" text
);
--> statement-breakpoint
CREATE TABLE "daily_rate_overrides" (
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"rate_plan_id" uuid NOT NULL,
	"stay_date" date NOT NULL,
	"price" numeric(12, 2),
	"min_stay" integer DEFAULT 1 NOT NULL,
	"max_stay" integer DEFAULT 365 NOT NULL,
	"closed_to_arrival" boolean DEFAULT false,
	"closed_to_departure" boolean DEFAULT false,
	"stop_sell" boolean DEFAULT false,
	"extra_guest_fee" numeric(12, 2) DEFAULT '0',
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "daily_rate_overrides_rate_plan_id_stay_date_pk" PRIMARY KEY("rate_plan_id","stay_date")
);
--> statement-breakpoint
CREATE TABLE "rate_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"unit_type_id" uuid NOT NULL,
	"name" text NOT NULL,
	"base_price" numeric(12, 2) DEFAULT '150' NOT NULL,
	"parent_rate_plan_id" uuid,
	"derivation_type" text,
	"derivation_value" numeric(12, 2),
	"cancellation_policy" text DEFAULT 'flexible',
	"is_default" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "properties" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"city" text NOT NULL,
	"country_code" text NOT NULL,
	"address" text NOT NULL,
	"latitude" numeric,
	"longitude" numeric,
	"tourism_license_number" text,
	"license_expiry_date" date,
	"check_in_time" text DEFAULT '15:00',
	"check_out_time" text DEFAULT '11:00',
	"photos" jsonb DEFAULT '[]'::jsonb,
	"amenities" jsonb DEFAULT '[]'::jsonb,
	"house_rules" text
);
--> statement-breakpoint
CREATE TABLE "reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"property_id" uuid NOT NULL,
	"unit_type_id" uuid NOT NULL,
	"assigned_unit_id" uuid NOT NULL,
	"rate_plan_id" uuid,
	"channel_code" text NOT NULL,
	"external_reservation_id" text,
	"status" text NOT NULL,
	"stay_range" daterange NOT NULL,
	"guest_first_name" text NOT NULL,
	"guest_last_name" text DEFAULT '' NOT NULL,
	"guest_email" text,
	"guest_phone" text,
	"adults" integer DEFAULT 1 NOT NULL,
	"children" integer DEFAULT 0 NOT NULL,
	"total_amount" numeric(12, 2) NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"raw_ota_payload" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reservations_organization_id_channel_code_external_reservation_id_unique" UNIQUE("organization_id","channel_code","external_reservation_id")
);
--> statement-breakpoint
CREATE TABLE "subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"endpoint" text NOT NULL,
	"subscription" jsonb NOT NULL,
	CONSTRAINT "subscriptions_organization_id_endpoint_unique" UNIQUE("organization_id","endpoint")
);
--> statement-breakpoint
CREATE TABLE "unit_types" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"property_id" uuid NOT NULL,
	"name" text NOT NULL,
	"max_occupancy" integer DEFAULT 2 NOT NULL,
	"base_occupancy" integer DEFAULT 2,
	"bedrooms" integer DEFAULT 1,
	"bathrooms" numeric DEFAULT '1'
);
--> statement-breakpoint
CREATE TABLE "units" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT current_setting('app.current_org_id')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"unit_type_id" uuid NOT NULL,
	"unit_number" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"housekeeping_status" text DEFAULT 'clean' NOT NULL,
	CONSTRAINT "units_unit_type_id_unit_number_unique" UNIQUE("unit_type_id","unit_number")
);
